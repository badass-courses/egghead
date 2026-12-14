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
import {
  LegacyIdentityStoreFailed,
  OPEN_RUN_BOUND_MS,
  legacyIdentityIndexWriter,
  legacyIdentityRunId,
  parseRailsUserId,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  applyLegacyIdentityLoad,
  exportFileSha256,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  LEGACY_INDEX_MAX_SKEW_MS,
  mysqlSignupRouteReaders,
  resolveSignupRoute,
  type SignupRoute,
} from "../apps/web/src/signup/signup-route";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { databaseTarget } from "./legacy-identity-index";
import {
  CHANGED_EMAIL,
  EXPECTED_COUNTS,
  LEGACY_KEY,
  PEOPLE,
  RAILS_IDS,
  SUPPRESSION_KEY,
  exportLines,
  forbiddenLogText,
  runLoader,
  withEnv,
} from "./legacy-identity-index.fixtures";

const raw = process.env["SIGNUP_MYSQL_TEST_URL"];
if (!raw) throw new Error("SIGNUP_MYSQL_TEST_URL must name a disposable loopback MySQL server");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("Physical sign-up suite refuses nonlocal MySQL");
const schema = `legacy_identity_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const keys = {
  EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY,
  EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY,
};
const ON = { ...keys, EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" };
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
    startedAt: z.string(),
    completedAt: z.string().nullable(),
  }),
);
async function runs() {
  const [rows] = await db.query(
    "SELECT runId, inputSha256, rowCount, CAST(startedAt AS CHAR) AS startedAt, CAST(completedAt AS CHAR) AS completedAt FROM egghead_LegacyIdentityIndexRun ORDER BY startedAt",
  );
  return runRows.parse(rows);
}

function routeFor(
  email: string,
  options: { env?: Record<string, string | undefined>; now?: number } = {},
): Promise<SignupRoute> {
  return withEnv(options.env ?? ON, () =>
    resolveSignupRoute(
      { emailNormalized: email.trim().toLowerCase(), now: options.now ?? Date.now() },
      mysqlSignupRouteReaders(db),
    ),
  );
}

/** The routes every fixture person should get from a healthy index. */
const HEALTHY: readonly [string, SignupRoute][] = [
  [PEOPLE.fresh, { kind: "cb_new" }],
  [PEOPLE.linkable, { kind: "cb_link", railsUserId: parseRailsUserId(RAILS_IDS.linkable) }],
  [PEOPLE.ambiguous, { kind: "rails", reason: "ambiguous_index" }],
  // PEOPLE.live also has a CB account: the live Rails subscription wins.
  [PEOPLE.live, { kind: "rails", reason: "live_rails_subscription" }],
  [PEOPLE.suppressed, { kind: "rails", reason: "suppressed" }],
  // A lifted suppression still routes to Rails until the fresh-consent slice.
  ["lifted.person@example.test", { kind: "rails", reason: "suppressed" }],
  [PEOPLE.existing, { kind: "existing_cb_account" }],
  // Imported CB member whose own Rails id is the index hit: just an account.
  [PEOPLE.imported, { kind: "existing_cb_account" }],
  [PEOPLE.relinked, { kind: "rails", reason: "rails_id_already_linked" }],
];
async function healthyRoutes(now = Date.now()) {
  return mapInOrder(HEALTHY, ([email]) => routeFor(email, { now }));
}

/** A writer that commits `limit` batches, then fails as a crash would. */
function crashingAfter(limit: number) {
  const writer = legacyIdentityIndexWriter(db);
  let batches = 0;
  const crashing: typeof writer = {
    ...writer,
    upsert: async (rows, run) => {
      if (++batches > limit) throw new Error("simulated crash");
      return writer.upsert(rows, run);
    },
  };
  return crashing;
}

async function plan(options: { emailChanged?: boolean; linkableLive?: boolean } = {}) {
  return planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines(options)),
    await legacyIdentityKey(keys),
  );
}

const loaderEnv = {
  ...keys,
  DATABASE_URL: schemaUrl.href,
  EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true",
};
const target = databaseTarget(schemaUrl.href);

/** The audited operator path: mark a dead run abandoned through the CLI. */
function abandonViaCli(runId: string) {
  const run = runLoader(["--abandon-run", runId, "--confirm-target", target], loaderEnv);
  logs.push(run.stdout, run.stderr);
  assert.equal(run.status, 0, run.stderr);
  const receipt = z
    .object({ mode: z.literal("abandon"), runId: z.string(), abandonedAt: z.number() })
    .parse(JSON.parse(run.stdout));
  assert.equal(receipt.runId, runId);
  return receipt;
}

void test("a partial load never makes the index fresh: rows present, run incomplete, routing goes to Rails", async () => {
  const startedAt = Date.now() - 5000;
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), await plan(), {
      inputSha256: sha256,
      startedAt,
      batchSize: 2,
    }),
    /simulated crash/,
  );
  assert.equal((await indexRows()).length, 2);
  assert.deepEqual(
    (await runs()).map(({ completedAt, rowCount }) => ({ completedAt, rowCount })),
    [{ completedAt: null, rowCount: EXPECTED_COUNTS.indexRows }],
  );
  assert.deepEqual(
    await mapInOrder([PEOPLE.fresh, PEOPLE.linkable, PEOPLE.ambiguous], (email) => routeFor(email)),
    Array.from({ length: 3 }, () => ({ kind: "rails", reason: "index_unavailable" })),
  );
  // The open run blocks the CLI's next apply until an operator abandons it.
  const blocked = runLoader(
    ["--file", file, "--apply", "--expect-sha256", sha256, "--confirm-target", target],
    loaderEnv,
  );
  logs.push(blocked.stdout, blocked.stderr);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /index_run_open/);
  abandonViaCli(legacyIdentityRunId(sha256, startedAt));
  // Abandoned is final: it can never be abandoned again or completed.
  const again = runLoader(
    ["--abandon-run", legacyIdentityRunId(sha256, startedAt), "--confirm-target", target],
    loaderEnv,
  );
  logs.push(again.stdout, again.stderr);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /index_run_abandon_failed/);
  await assert.rejects(
    legacyIdentityIndexWriter(db).completeRun(legacyIdentityRunId(sha256, startedAt), Date.now()),
    /index_run_complete_failed/,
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
  // Same schema name on another endpoint, another user, another schema, or a
  // bare schema name: all refused before any connection.
  const otherPort = new URL(schemaUrl.href);
  otherPort.port = "1";
  const otherUser = new URL(schemaUrl.href);
  otherUser.username = "someone_else";
  const refusals = [
    databaseTarget(otherPort.href),
    databaseTarget(otherUser.href),
    `${target.slice(0, target.lastIndexOf("/"))}/other_test`,
    schema,
  ].map((wrong) =>
    runLoader(
      ["--file", file, "--apply", "--expect-sha256", sha256, "--confirm-target", wrong],
      loaderEnv,
    ),
  );
  for (const refused of refusals) {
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
    .object({ mode: z.literal("apply"), runId: z.string(), stamped: z.number() })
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
  assert.equal((await runs()).filter((run) => run.completedAt !== null).length, 2);

  const ambiguousHmac = await legacyIdentityHmac(PEOPLE.ambiguous, await legacyIdentityKey(keys));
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
      "egghead_LegacyIdentityIndexRun.abandonedAt",
    ],
  );
});

void test("routing against native MySQL: every route and reason", async () => {
  const captured: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods)
    console[method] = (...args: unknown[]) => void captured.push(args.map(String).join(" "));
  try {
    assert.deepEqual(
      await healthyRoutes(),
      HEALTHY.map(([, expected]) => expected),
    );
    // The flag comes only from process.env.
    assert.deepEqual(
      await mapInOrder([undefined, "true", "0"], (flag) =>
        routeFor(PEOPLE.fresh, { env: { ...ON, EGGHEAD_NATIVE_SIGNUP_ENABLED: flag } }),
      ),
      Array.from({ length: 3 }, () => ({ kind: "rails", reason: "flag_off" })),
    );
    // Missing suppression key fails closed to Rails; never to a CB account.
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, {
        env: { ...ON, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: undefined },
      }),
      { kind: "rails", reason: "suppressed" },
    );
    // Missing, malformed or reused index key degrades to Rails, never to cb_new.
    assert.deepEqual(
      await mapInOrder([undefined, "short", SUPPRESSION_KEY, LEGACY_KEY], (legacy) =>
        routeFor(PEOPLE.fresh, {
          env: {
            ...ON,
            EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: legacy,
            // The last case reuses the index key as the suppression key.
            ...(legacy === LEGACY_KEY ? { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: LEGACY_KEY } : {}),
          },
        }),
      ),
      [
        { kind: "rails", reason: "index_unavailable" },
        { kind: "rails", reason: "index_unavailable" },
        { kind: "rails", reason: "index_unavailable" },
        // Reused key: the suppression check runs first with the reused value and misses,
        // then the index refuses the key.
        { kind: "rails", reason: "index_unavailable" },
      ],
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

void test("completed run 1 then crashed run 2: touched and untouched rows route correctly, freshness is not extended", async () => {
  const existingRuns = await runs();
  const lastCompleted = existingRuns.findLast((run) => run.completedAt !== null);
  assert.ok(lastCompleted?.completedAt);
  await sleep(1100);
  const crashStartedAt = Date.now();
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), await plan(), {
      inputSha256: sha256,
      startedAt: crashStartedAt,
      batchSize: 2,
    }),
    /simulated crash/,
  );
  const rows = await indexRows();
  const touched = rows.filter((row) => row.refreshedAt === String(crashStartedAt));
  assert.equal(touched.length, 2);
  assert.ok(rows.length > touched.length);
  // Both the rows the crashed run re-stamped and those it never reached still route.
  assert.deepEqual(
    await healthyRoutes(),
    HEALTHY.map(([, expected]) => expected),
  );
  // Freshness still comes from run 1: past its 72h, the crash does not keep the index alive.
  assert.deepEqual(
    await routeFor(PEOPLE.linkable, {
      now: Number(lastCompleted.completedAt) + LEGACY_INDEX_MAX_AGE_MS + 1,
    }),
    { kind: "rails", reason: "index_unavailable" },
  );
  abandonViaCli(legacyIdentityRunId(sha256, crashStartedAt));
});

void test("overlapping loads: a resumed older run cannot revert rows a newer completed run wrote", async () => {
  const writer = legacyIdentityIndexWriter(db);
  // Run 2 starts and commits one batch, then stalls.
  await sleep(1100);
  const startedRun2 = Date.now();
  const run2 = legacyIdentityRunId(sha256, startedRun2);
  const plan2 = await plan();
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), plan2, {
      inputSha256: sha256,
      startedAt: startedRun2,
      batchSize: 2,
    }),
    /simulated crash/,
  );
  // Single writer: run 3 cannot start while run 2 is open and young.
  const plan3 = await plan({ linkableLive: true });
  const run3Sha = "f".repeat(64);
  await sleep(1100);
  await assert.rejects(
    applyLegacyIdentityLoad(writer, plan3, {
      inputSha256: run3Sha,
      startedAt: Date.now(),
      batchSize: 2,
    }),
    /index_run_open/,
  );
  // An operator abandons run 2 (audited); run 3 then starts and completes.
  abandonViaCli(run2);
  await sleep(1100);
  const startedRun3 = Date.now();
  const run3 = await applyLegacyIdentityLoad(writer, plan3, {
    inputSha256: run3Sha,
    startedAt: startedRun3,
    batchSize: 2,
  });
  assert.equal(run3.stamped, EXPECTED_COUNTS.indexRows);
  assert.deepEqual(await routeFor(PEOPLE.linkable), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // Run 2's process wakes up anyway: it writes every row with its older stamp,
  // then crashes. Its completion is refused because it was abandoned.
  await writer.upsert(plan2.rows, { runId: run2, refreshedAt: startedRun2 });
  await assert.rejects(writer.completeRun(run2, Date.now()), /index_run_complete_failed/);
  // Every run-3 row keeps run 3's stamp and flag: still eligible, still live.
  const rows = await indexRows();
  assert.equal(rows.length, EXPECTED_COUNTS.indexRows);
  assert.ok(rows.every((row) => row.sourceRunId === run3.runId));
  assert.ok(rows.every((row) => row.refreshedAt === String(startedRun3)));
  assert.deepEqual(await routeFor(PEOPLE.linkable), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  assert.deepEqual(
    await mapInOrder([PEOPLE.fresh, PEOPLE.ambiguous, PEOPLE.live, PEOPLE.imported], (email) =>
      routeFor(email),
    ),
    [
      { kind: "cb_new" },
      { kind: "rails", reason: "ambiguous_index" },
      { kind: "rails", reason: "live_rails_subscription" },
      { kind: "existing_cb_account" },
    ],
  );
});

void test("email change: the old address's row is kept but ineligible, so it is no hit, never a link", async () => {
  const changed = await plan({ emailChanged: true });
  await sleep(1100);
  const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), changed, {
    inputSha256: "e".repeat(64),
    startedAt: Date.now(),
    batchSize: 2,
  });
  assert.equal(result.stamped, EXPECTED_COUNTS.indexRows);
  const key = await legacyIdentityKey(keys);
  const oldHmac = await legacyIdentityHmac(PEOPLE.linkable, key);
  // Kept, not deleted: the stale row is still in the table.
  assert.ok((await indexRows()).some((row) => row.emailHmac === oldHmac));
  // Old address: no eligible hit, so a fresh CB account, never cb_link to the Rails user.
  assert.deepEqual(await routeFor(PEOPLE.linkable), { kind: "cb_new" });
  // New address: the Rails user, now with a live subscription.
  assert.deepEqual(await routeFor(CHANGED_EMAIL), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // Everyone else is unchanged.
  assert.deepEqual(
    await mapInOrder([PEOPLE.ambiguous, PEOPLE.imported, PEOPLE.relinked], (email) =>
      routeFor(email),
    ),
    [
      { kind: "rails", reason: "ambiguous_index" },
      { kind: "existing_cb_account" },
      { kind: "rails", reason: "rails_id_already_linked" },
    ],
  );
});

void test("single writer: concurrent starts admit exactly one; an open run past the bound does not block", async () => {
  const second = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  try {
    const startedAt = Date.now() + 10_000;
    const attempts = await Promise.allSettled(
      [
        { client: db, sha: "1".repeat(64) },
        { client: second, sha: "2".repeat(64) },
      ].map(({ client, sha }) =>
        legacyIdentityIndexWriter(client).startRun({
          runId: legacyIdentityRunId(sha, startedAt),
          inputSha256: sha,
          rowCount: 1,
          startedAt,
        }),
      ),
    );
    const won = attempts.filter((attempt) => attempt.status === "fulfilled");
    const lost = attempts.filter((attempt) => attempt.status === "rejected");
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.ok(lost.every((attempt) => attempt.reason instanceof LegacyIdentityStoreFailed));
    const winner = attempts[0]?.status === "fulfilled" ? "1".repeat(64) : "2".repeat(64);
    abandonViaCli(legacyIdentityRunId(winner, startedAt));
    // A run open longer than the bound is presumed dead and does not block.
    const stale = Date.now() - OPEN_RUN_BOUND_MS - 60_000;
    await legacyIdentityIndexWriter(db).startRun({
      runId: legacyIdentityRunId("3".repeat(64), stale),
      inputSha256: "3".repeat(64),
      rowCount: 1,
      startedAt: stale,
    });
    const fresh = Date.now();
    await legacyIdentityIndexWriter(db).startRun({
      runId: legacyIdentityRunId("4".repeat(64), fresh),
      inputSha256: "4".repeat(64),
      rowCount: 1,
      startedAt: fresh,
    });
    abandonViaCli(legacyIdentityRunId("4".repeat(64), fresh));
  } finally {
    await second.end();
  }
});

void test("a completion in the future beyond the stated skew is not freshness", async () => {
  const future = Date.now() + LEGACY_INDEX_MAX_SKEW_MS + 60_000;
  const runId = legacyIdentityRunId("5".repeat(64), future);
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, completedAt) VALUES (?, ?, 0, ?, ?)",
    [runId, "5".repeat(64), future - 1000, future],
  );
  try {
    assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "rails", reason: "index_unavailable" });
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityIndexRun WHERE runId = ?", [runId]);
  }
  assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "cb_new" });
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
