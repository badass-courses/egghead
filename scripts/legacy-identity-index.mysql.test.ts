// Opt-in physical MySQL 8 proof. Creates and drops its own loopback *_test schema.
// SIGNUP_MYSQL_TEST_URL=mysql://root:root@127.0.0.1:3306/ pnpm signup:mysql-test
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql from "mysql2/promise";
import { z } from "zod";
import { legacyIdentityHmac, legacyIdentityKey } from "../apps/web/src/signup/legacy-identity-hmac";
import { legacyIdentityIndexWriter } from "../apps/web/src/signup/legacy-identity-index";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  applyLegacyIdentityLoad,
  exportFileSha256,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  createSignupRouter,
  mysqlSignupRouteReaders,
  type SignupRoute,
} from "../apps/web/src/signup/signup-route";
import { databaseTarget } from "./legacy-identity-index";
import {
  EXPECTED_COUNTS,
  LEGACY_KEY,
  PEOPLE,
  RAILS_IDS,
  SUPPRESSION_KEY,
  exportLines,
  forbiddenLogText,
  runLoader,
} from "./legacy-identity-index.fixtures";

const raw = process.env["SIGNUP_MYSQL_TEST_URL"];
if (!raw) throw new Error("SIGNUP_MYSQL_TEST_URL must name a disposable loopback MySQL server");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("Physical sign-up suite refuses nonlocal MySQL");
const schema = `legacy_identity_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const env = {
  EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
  EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY,
};
const ON = { ...env, EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" };
const db = await mysql.createConnection({
  uri: server.href,
  multipleStatements: false,
  timezone: "Z",
});
const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "legacy-identity-mysql-"));
const file = join(dir, "export.jsonl");
writeFileSync(file, exportLines(), { mode: 0o600 });
const sha256 = exportFileSha256(readFileSync(file));
const logs: string[] = [];

function liveTable(name: string) {
  const ddl = readFileSync("apps/builder-egghead/test/fixtures/live-schema.sql", "utf8");
  const match = new RegExp(`CREATE TABLE \`${name}\` \\([\\s\\S]*?\\) ENGINE=[^;]*;`).exec(ddl);
  if (!match) throw new Error(`live schema lacks ${name}`);
  return match[0].replace(/;$/, "");
}

/** The reviewed migration file itself, statement by statement. */
function migrationStatements() {
  return readFileSync("apps/web/src/signup/migrations/0001-legacy-identity-index.sql", "utf8")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

before(async () => {
  // No IF NOT EXISTS: never reuse or alter someone else's schema.
  await db.query(`CREATE DATABASE \`${schema}\``);
  await db.changeUser({ database: schema });
  const statements = migrationStatements();
  assert.equal(statements.length, 2);
  await mapInOrder(statements, (statement) => db.query(statement));
  await db.query(liveTable("egghead_User"));
  await db.query(liveTable("egghead_ErasureSuppression"));
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', NULL), (?, 'fixture', CURRENT_TIMESTAMP(3))",
    [
      await suppressionHmac(PEOPLE.suppressed, SUPPRESSION_KEY),
      await suppressionHmac("lifted.person@example.test", SUPPRESSION_KEY),
    ],
  );
  // Stored casing differs from the normalised lookup on purpose.
  await db.query(
    "INSERT INTO egghead_User (id, email, fields) VALUES ('u-existing', 'Already.CB@Example.test', JSON_OBJECT()), ('u-relinked', 'new.address@example.test', JSON_OBJECT('legacyRailsUserId', ?)), ('u-imported', ?, JSON_OBJECT('legacyRailsUserId', ?)), ('u-live', ?, JSON_OBJECT())",
    [String(RAILS_IDS.relinked), PEOPLE.imported, String(RAILS_IDS.imported), PEOPLE.live],
  );
});

after(async () => {
  try {
    await db.query(`DROP DATABASE \`${schema}\``);
  } finally {
    await db.end();
    rmSync(dir, { recursive: true });
  }
});

const rowsSchema = z.array(
  z.object({
    emailHmac: z.string(),
    railsUserId: z.string(),
    hasLiveRailsSubscription: z.number(),
    refreshedAt: z.string(),
    sourceRunId: z.string(),
  }),
);
/** Row identity without the run stamp and refresh time, which every run advances. */
function identity(rows: z.infer<typeof rowsSchema>) {
  return rows.map(({ emailHmac, railsUserId, hasLiveRailsSubscription }) => ({
    emailHmac,
    railsUserId,
    hasLiveRailsSubscription,
  }));
}
async function indexRows() {
  const [rows] = await db.query(
    "SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription, CAST(refreshedAt AS CHAR) AS refreshedAt, sourceRunId FROM egghead_LegacyIdentityIndex ORDER BY emailHmac, railsUserId",
  );
  return rowsSchema.parse(rows);
}
const runRows = z.array(
  z.object({
    runId: z.string(),
    inputSha256: z.string(),
    rowCount: z.number(),
    completed: z.number(),
  }),
);
async function runs() {
  const [rows] = await db.query(
    "SELECT runId, inputSha256, rowCount, completedAt IS NOT NULL AS completed FROM egghead_LegacyIdentityIndexRun ORDER BY startedAt",
  );
  return runRows.parse(rows);
}

function routeFor(
  email: string,
  options: { env?: Record<string, string>; now?: number } = {},
): Promise<SignupRoute> {
  const bound = options.env ?? ON;
  return createSignupRouter(
    bound,
    mysqlSignupRouteReaders(db, bound),
  )({
    emailNormalized: email.trim().toLowerCase(),
    now: options.now ?? Date.now(),
  });
}

const loaderEnv = {
  ...env,
  DATABASE_URL: schemaUrl.href,
  EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true",
};
const target = databaseTarget(schemaUrl.href);

void test("a partial load never makes the index fresh: rows present, run incomplete, routing goes to Rails", async () => {
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    legacyIdentityKey(env),
  );
  const writer = legacyIdentityIndexWriter(db);
  let batches = 0;
  const crashing: typeof writer = {
    ...writer,
    upsert: async (rows, run) => {
      if (++batches > 1) throw new Error("simulated crash after the first committed batch");
      return writer.upsert(rows, run);
    },
  };
  await assert.rejects(
    applyLegacyIdentityLoad(crashing, plan, {
      inputSha256: sha256,
      startedAt: Date.now() - 5000,
      batchSize: 2,
    }),
    /simulated crash/,
  );
  assert.equal((await indexRows()).length, 2);
  assert.deepEqual(
    (await runs()).map(({ completed, rowCount }) => ({ completed, rowCount })),
    [{ completed: 0, rowCount: EXPECTED_COUNTS.indexRows }],
  );
  // The first batch's rows are real, but without a completed run nothing is trusted.
  const hashes = new Set((await indexRows()).map((row) => row.emailHmac));
  const digests = await Promise.all(
    [PEOPLE.fresh, PEOPLE.linkable, PEOPLE.ambiguous, PEOPLE.live].map((email) =>
      legacyIdentityHmac(email, legacyIdentityKey(env)),
    ),
  );
  assert.ok(digests.some((digest) => hashes.has(digest)));
  assert.deepEqual(
    await Promise.all(
      [PEOPLE.fresh, PEOPLE.linkable, PEOPLE.ambiguous].map((email) => routeFor(email)),
    ),
    Array.from({ length: 3 }, () => ({ kind: "rails", reason: "index_unavailable" })),
  );
});

void test("loader: dry-run counts, wrong targets refused, apply twice is idempotent and keeps ambiguity", async () => {
  const dry = runLoader(["--file", file, "--dry-run"], loaderEnv);
  logs.push(dry.stdout, dry.stderr);
  assert.equal(dry.status, 0, dry.stderr);
  const { sha256: printed, ...counts } = z
    .object({ sha256: z.string() })
    .catchall(z.unknown())
    .parse(JSON.parse(dry.stdout));
  assert.equal(printed, sha256);
  assert.deepEqual(counts, { mode: "dry-run", ...EXPECTED_COUNTS, writes: 0 });

  const untouched = await indexRows();
  // Same schema name on another endpoint, another user, or another schema: all refused
  // before any connection.
  const otherPort = new URL(schemaUrl.href);
  otherPort.port = "1";
  const otherUser = new URL(schemaUrl.href);
  otherUser.username = "someone_else";
  for (const wrong of [
    databaseTarget(otherPort.href),
    databaseTarget(otherUser.href),
    `${target.slice(0, target.lastIndexOf("/"))}/other_test`,
    schema,
  ]) {
    const refused = runLoader(
      ["--file", file, "--apply", "--expect-sha256", sha256, "--confirm-target", wrong],
      loaderEnv,
    );
    logs.push(refused.stdout, refused.stderr);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /wrong_target/);
  }
  assert.deepEqual(await indexRows(), untouched);

  const apply = () =>
    runLoader(
      [
        "--file",
        file,
        "--apply",
        "--expect-sha256",
        sha256,
        "--confirm-target",
        target,
        "--batch-size",
        "2",
      ],
      loaderEnv,
    );
  const first = apply();
  logs.push(first.stdout, first.stderr);
  assert.equal(first.status, 0, first.stderr);
  const firstSummary = z
    .object({
      mode: z.literal("apply"),
      runId: z.string(),
      upserted: z.number(),
      stamped: z.number(),
    })
    .parse(JSON.parse(first.stdout));
  assert.match(firstSummary.runId, new RegExp(`^lii-\\d{8}T\\d{6}Z-${sha256.slice(0, 8)}$`));
  assert.equal(firstSummary.stamped, EXPECTED_COUNTS.indexRows);
  const once = await indexRows();
  // Run ids are per second; a second run in the same second is refused by the run key.
  await sleep(1100);
  const second = apply();
  logs.push(second.stdout, second.stderr);
  assert.equal(second.status, 0, second.stderr);
  const twice = await indexRows();
  assert.equal(once.length, EXPECTED_COUNTS.indexRows);
  assert.deepEqual(identity(twice), identity(once));
  assert.ok(
    twice.every((row, index) => BigInt(row.refreshedAt) >= BigInt(once[index]?.refreshedAt ?? "0")),
  );
  const completed = (await runs()).filter((run) => run.completed === 1);
  assert.equal(completed.length, 2);
  assert.ok(completed.every((run) => run.inputSha256 === sha256));

  const ambiguousHmac = await legacyIdentityHmac(PEOPLE.ambiguous, legacyIdentityKey(env));
  assert.deepEqual(
    twice.filter((row) => row.emailHmac === ambiguousHmac).map((row) => row.railsUserId),
    [String(RAILS_IDS.ambiguousA), String(RAILS_IDS.ambiguousB)],
  );
  // The tables hold digests, ids and counts only: no column can carry an address.
  const [columns] = await db.query(
    "SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'egghead_LegacyIdentity%' ORDER BY TABLE_NAME, ORDINAL_POSITION",
    [schema],
  );
  assert.deepEqual(
    z
      .array(z.object({ tableName: z.string(), name: z.string() }))
      .parse(columns)
      .map((column) => `${column.tableName}.${column.name}`),
    [
      "egghead_LegacyIdentityIndex.emailHmac",
      "egghead_LegacyIdentityIndex.railsUserId",
      "egghead_LegacyIdentityIndex.hasLiveRailsSubscription",
      "egghead_LegacyIdentityIndex.refreshedAt",
      "egghead_LegacyIdentityIndex.sourceRunId",
      "egghead_LegacyIdentityIndexRun.runId",
      "egghead_LegacyIdentityIndexRun.inputSha256",
      "egghead_LegacyIdentityIndexRun.rowCount",
      "egghead_LegacyIdentityIndexRun.startedAt",
      "egghead_LegacyIdentityIndexRun.completedAt",
    ],
  );
  const dump = JSON.stringify([twice, await runs()]).toLowerCase();
  for (const email of Object.values(PEOPLE)) assert.ok(!dump.includes(email.toLowerCase()));
});

void test("routing against native MySQL: every route and reason", async () => {
  const captured: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods)
    console[method] = (...args: unknown[]) => void captured.push(args.map(String).join(" "));
  try {
    assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "cb_new" });
    assert.deepEqual(await routeFor(PEOPLE.linkable), {
      kind: "cb_link",
      railsUserId: String(RAILS_IDS.linkable),
    });
    assert.deepEqual(await routeFor(PEOPLE.ambiguous), {
      kind: "rails",
      reason: "ambiguous_index",
    });
    // PEOPLE.live also has a CB account: the live Rails subscription wins.
    assert.deepEqual(await routeFor(PEOPLE.live), {
      kind: "rails",
      reason: "live_rails_subscription",
    });
    assert.deepEqual(await routeFor(PEOPLE.suppressed), { kind: "rails", reason: "suppressed" });
    // A lifted suppression still routes to Rails until the fresh-consent slice.
    assert.deepEqual(await routeFor("lifted.person@example.test"), {
      kind: "rails",
      reason: "suppressed",
    });
    assert.deepEqual(await routeFor(PEOPLE.existing), { kind: "existing_cb_account" });
    // Imported CB member whose own Rails id is the index hit: just an account.
    assert.deepEqual(await routeFor(PEOPLE.imported), { kind: "existing_cb_account" });
    assert.deepEqual(await routeFor(PEOPLE.relinked), {
      kind: "rails",
      reason: "rails_id_already_linked",
    });
    // Flag comes only from the bound env.
    assert.deepEqual(await routeFor(PEOPLE.fresh, { env }), { kind: "rails", reason: "flag_off" });
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, { env: { ...ON, EGGHEAD_NATIVE_SIGNUP_ENABLED: "true" } }),
      { kind: "rails", reason: "flag_off" },
    );
    // Missing suppression key fails closed to Rails; never to a CB account.
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, {
        env: { EGGHEAD_NATIVE_SIGNUP_ENABLED: "1", EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY },
      }),
      { kind: "rails", reason: "suppressed" },
    );
    // Missing, malformed or reused index key degrades to Rails, never to cb_new.
    assert.deepEqual(
      await Promise.all(
        [
          {},
          { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "short" },
          { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: SUPPRESSION_KEY },
        ].map((legacy) =>
          routeFor(PEOPLE.fresh, {
            env: {
              EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
              EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY,
              ...legacy,
            },
          }),
        ),
      ),
      Array.from({ length: 3 }, () => ({ kind: "rails", reason: "index_unavailable" })),
    );
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, { now: Date.now() + LEGACY_INDEX_MAX_AGE_MS + 60_000 }),
      { kind: "rails", reason: "index_unavailable" },
    );
    // One table missing at a time; renames are ordered, never concurrent.
    const missing = await mapInOrder(
      ["egghead_LegacyIdentityIndex", "egghead_LegacyIdentityIndexRun"],
      async (table) => {
        await db.query(`RENAME TABLE ${table} TO ${table}Away`);
        try {
          return await routeFor(PEOPLE.linkable);
        } finally {
          await db.query(`RENAME TABLE ${table}Away TO ${table}`);
        }
      },
    );
    assert.deepEqual(
      missing,
      Array.from({ length: 2 }, () => ({ kind: "rails", reason: "index_unavailable" })),
    );
  } finally {
    methods.forEach((method, index) => {
      const original = originals[index];
      if (original) console[method] = original;
    });
  }
  logs.push(...captured);
});

void test("no PII in any captured log line", async () => {
  const [rows] = await db.query("SELECT emailHmac FROM egghead_LegacyIdentityIndex");
  const hmacs = z
    .array(z.object({ emailHmac: z.string() }))
    .parse(rows)
    .map((row) => row.emailHmac);
  const forbidden = forbiddenLogText(hmacs);
  assert.ok(logs.length > 0);
  for (const line of logs)
    for (const text of forbidden) assert.ok(!line.includes(text), "log line leaked identity data");
});
