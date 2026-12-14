// Opt-in physical MySQL 8 proof. Creates and drops its own loopback *_test schema.
// SIGNUP_MYSQL_TEST_URL=mysql://root:root@127.0.0.1:3306/ pnpm signup:mysql-test
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql from "mysql2/promise";
import { z } from "zod";
import { legacyIdentityHmac, legacyIdentityKey } from "../apps/web/src/signup/legacy-identity-hmac";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  mysqlSignupRouteReaders,
  resolveSignupRoute,
  type SignupRoute,
} from "../apps/web/src/signup/signup-route";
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
const db = await mysql.createConnection({
  uri: server.href,
  multipleStatements: false,
  timezone: "Z",
});
const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "legacy-identity-mysql-"));
const logs: string[] = [];

function liveTable(name: string) {
  const ddl = readFileSync("apps/builder-egghead/test/fixtures/live-schema.sql", "utf8");
  const match = new RegExp(`CREATE TABLE \`${name}\` \\([\\s\\S]*?\\) ENGINE=[^;]*;`).exec(ddl);
  if (!match) throw new Error(`live schema lacks ${name}`);
  return match[0].replace(/;$/, "");
}

before(async () => {
  // No IF NOT EXISTS: never reuse or alter someone else's schema.
  await db.query(`CREATE DATABASE \`${schema}\``);
  await db.changeUser({ database: schema });
  const migration = readFileSync(
    "apps/web/src/signup/migrations/0001-legacy-identity-index.sql",
    "utf8",
  )
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim()
    .replace(/;$/, "");
  await db.query(migration);
  await db.query(liveTable("egghead_User"));
  await db.query(liveTable("egghead_ErasureSuppression"));
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', NULL), (?, 'fixture', CURRENT_TIMESTAMP(3))",
    [
      await suppressionHmac(PEOPLE.suppressed, SUPPRESSION_KEY),
      await suppressionHmac("lifted.person@example.test", SUPPRESSION_KEY),
    ],
  );
  await db.query(
    "INSERT INTO egghead_User (id, email, fields) VALUES ('u-existing', ?, JSON_OBJECT()), ('u-relinked', 'new.address@example.test', JSON_OBJECT('legacyRailsUserId', ?))",
    // Stored with different case: CB lookups must not depend on stored casing.
    ["Already.CB@Example.test", String(RAILS_IDS.relinked)],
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
/** Row identity without the refresh time, which a rerun advances. */
function identity(rows: z.infer<typeof rowsSchema>) {
  return rows.map(({ emailHmac, railsUserId, hasLiveRailsSubscription, sourceRunId }) => ({
    emailHmac,
    railsUserId,
    hasLiveRailsSubscription,
    sourceRunId,
  }));
}

async function indexRows() {
  const [rows] = await db.query(
    "SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription, CAST(refreshedAt AS CHAR) AS refreshedAt, sourceRunId FROM egghead_LegacyIdentityIndex ORDER BY emailHmac, railsUserId",
  );
  return rowsSchema.parse(rows);
}

function loaderEnv(extra: Record<string, string> = {}) {
  return {
    ...env,
    DATABASE_URL: schemaUrl.href,
    EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true",
    ...extra,
  };
}

void test("loader: dry-run counts, wrong database refused, apply twice is idempotent and keeps ambiguity", async () => {
  const file = join(dir, "export.jsonl");
  writeFileSync(file, exportLines(), { mode: 0o600 });
  const dry = runLoader(["--file", file, "--dry-run"], loaderEnv());
  logs.push(dry.stdout, dry.stderr);
  assert.equal(dry.status, 0, dry.stderr);
  const { sha256, ...counts } = z
    .object({ sha256: z.string() })
    .catchall(z.unknown())
    .parse(JSON.parse(dry.stdout));
  assert.deepEqual(counts, { mode: "dry-run", ...EXPECTED_COUNTS, writes: 0 });
  assert.deepEqual(await indexRows(), []);

  const wrong = runLoader(
    ["--file", file, "--apply", "--expect-sha256", sha256, "--confirm-database", "other_test"],
    loaderEnv(),
  );
  logs.push(wrong.stdout, wrong.stderr);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /wrong_database/);
  assert.deepEqual(await indexRows(), []);

  const apply = () =>
    runLoader(
      [
        "--file",
        file,
        "--apply",
        "--expect-sha256",
        sha256,
        "--confirm-database",
        schema,
        "--batch-size",
        "2",
      ],
      loaderEnv(),
    );
  const first = apply();
  logs.push(first.stdout, first.stderr);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /"mode":"apply"/);
  assert.match(first.stdout, /"upserted":5,"stamped":5/);
  const once = await indexRows();
  const second = apply();
  logs.push(second.stdout, second.stderr);
  assert.equal(second.status, 0, second.stderr);
  const twice = await indexRows();
  assert.equal(once.length, EXPECTED_COUNTS.indexRows);
  assert.deepEqual(identity(twice), identity(once));
  assert.ok(
    twice.every((row, index) => BigInt(row.refreshedAt) >= BigInt(once[index]?.refreshedAt ?? "0")),
  );

  const ambiguousHmac = await legacyIdentityHmac(PEOPLE.ambiguous, legacyIdentityKey(env));
  assert.deepEqual(
    twice.filter((row) => row.emailHmac === ambiguousHmac).map((row) => row.railsUserId),
    [String(RAILS_IDS.ambiguousA), String(RAILS_IDS.ambiguousB)],
  );
  // The table holds digests and ids only: no column can carry an address.
  const [columns] = await db.query(
    "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'egghead_LegacyIdentityIndex' ORDER BY ORDINAL_POSITION",
    [schema],
  );
  assert.deepEqual(
    z
      .array(z.object({ name: z.string() }))
      .parse(columns)
      .map((column) => column.name),
    ["emailHmac", "railsUserId", "hasLiveRailsSubscription", "refreshedAt", "sourceRunId"],
  );
  const dump = JSON.stringify(twice).toLowerCase();
  for (const email of Object.values(PEOPLE)) assert.ok(!dump.includes(email.toLowerCase()));
});

async function routeFor(
  email: string,
  options: { enabled?: boolean; env?: Record<string, string>; now?: number } = {},
): Promise<SignupRoute> {
  return resolveSignupRoute(
    { emailNormalized: email.trim().toLowerCase(), now: options.now ?? Date.now() },
    { enabled: options.enabled ?? true, readers: mysqlSignupRouteReaders(db, options.env ?? env) },
  );
}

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
    assert.deepEqual(await routeFor(PEOPLE.relinked), {
      kind: "rails",
      reason: "rails_id_already_linked",
    });
    assert.deepEqual(await routeFor(PEOPLE.fresh, { enabled: false }), {
      kind: "rails",
      reason: "flag_off",
    });
    // Missing suppression key fails closed to Rails; never to a CB account.
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, { env: { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: LEGACY_KEY } }),
      { kind: "rails", reason: "suppressed" },
    );
    // Missing or malformed index key degrades to Rails, never to cb_new.
    assert.deepEqual(
      await Promise.all(
        [{}, { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "short" }].map((legacy) =>
          routeFor(PEOPLE.fresh, {
            env: { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: SUPPRESSION_KEY, ...legacy },
          }),
        ),
      ),
      [
        { kind: "rails", reason: "index_unavailable" },
        { kind: "rails", reason: "index_unavailable" },
      ],
    );
    assert.deepEqual(
      await routeFor(PEOPLE.fresh, { now: Date.now() + LEGACY_INDEX_MAX_AGE_MS + 60_000 }),
      {
        kind: "rails",
        reason: "index_unavailable",
      },
    );
    await db.query("RENAME TABLE egghead_LegacyIdentityIndex TO egghead_LegacyIdentityIndexAway");
    try {
      assert.deepEqual(await routeFor(PEOPLE.linkable), {
        kind: "rails",
        reason: "index_unavailable",
      });
    } finally {
      await db.query("RENAME TABLE egghead_LegacyIdentityIndexAway TO egghead_LegacyIdentityIndex");
    }
    await db.query("CREATE TABLE egghead_LegacyIdentityIndexHold LIKE egghead_LegacyIdentityIndex");
    await db.query(
      "RENAME TABLE egghead_LegacyIdentityIndex TO egghead_LegacyIdentityIndexFull, egghead_LegacyIdentityIndexHold TO egghead_LegacyIdentityIndex",
    );
    try {
      // An empty index is not evidence that nobody exists on Rails.
      assert.deepEqual(await routeFor(PEOPLE.fresh), {
        kind: "rails",
        reason: "index_unavailable",
      });
    } finally {
      await db.query(
        "RENAME TABLE egghead_LegacyIdentityIndex TO egghead_LegacyIdentityIndexHold, egghead_LegacyIdentityIndexFull TO egghead_LegacyIdentityIndex",
      );
      await db.query("DROP TABLE egghead_LegacyIdentityIndexHold");
    }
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
