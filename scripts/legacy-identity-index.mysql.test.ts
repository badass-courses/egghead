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
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  LegacyIdentityStoreFailed,
  OPEN_RUN_BOUND_MS,
  legacyIdentityIndexReader,
  legacyIdentityIndexWriter,
  legacyIdentityRunId,
  parseRailsUserId,
  type LegacyIdentityRow,
  type SqlQueryClient,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  applyLegacyIdentityLoad,
  exportFileSha256,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
  planMarkerRotation,
  previewLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import {
  LEGACY_INDEX_MAX_AGE_MS,
  LEGACY_INDEX_MAX_SKEW_MS,
  LEGACY_INDEX_SEAL_ENV,
  mysqlSignupRouteReaders,
  resolveSignupRoute,
  type SignupRoute,
} from "../apps/web/src/signup/signup-route";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { databaseTarget } from "./legacy-identity-index";
import { deletedPeople } from "./legacy-identity-seal";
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
/** The fingerprint of the test index key, as every run started here stores it. */
const KEY_FINGERPRINT = await legacyIdentityKeyFingerprint(await legacyIdentityKey(keys));
const SUPPRESSION_FINGERPRINT = await suppressionKeyFingerprint(SUPPRESSION_KEY);
/** A second valid index key: a different key, as a misconfigured deploy would hold. */
const OTHER_INDEX_KEY = "b7".repeat(32);
const db = await mysql.createConnection({
  uri: server.href,
  multipleStatements: false,
  timezone: "Z",
});
const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "legacy-identity-mysql-"));
const file = join(dir, "export.jsonl");
writeFileSync(file, exportLines(), { mode: 0o600 });
const sha256 = exportFileSha256(readFileSync(file));
// Lockjaw's manifest for the export: captured now, after the seeded erasure stamp.
const manifestFor = (exportSha256: string, capturedAt = new Date().toISOString()) =>
  JSON.stringify({ version: 1, exportSha256, capturedAt, capturedBy: "Lockjaw" });
const manifestFile = join(dir, "export.manifest.json");
writeFileSync(manifestFile, manifestFor(sha256), { mode: 0o600 });
const manifestArgs = [
  "--manifest",
  manifestFile,
  "--expect-manifest-sha256",
  exportFileSha256(readFileSync(manifestFile)),
];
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
  // Four tables and the lock row seed.
  assert.equal(statements.length, 5);
  await mapInOrder(statements, (statement) => db.query(statement));
  // As the CB erasure pass records it once its key is proven (erasure-cb-legacy-index tests cover that side).
  // An old erasure stamp (1 ms): every export captured during the suite postdates it.
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ?, lastErasureAppliedAt = 1, lastErasureRunSha256 = ? WHERE id = 1",
    [SUPPRESSION_FINGERPRINT, "0".repeat(64)],
  );
  await db.query(liveTable("egghead_User"));
  await db.query(liveTable("egghead_ErasureSuppression"));
  // scripts/sql/returned-payer-lift.sql adds this column.
  await db.query("ALTER TABLE egghead_ErasureSuppression ADD COLUMN reErasedAt timestamp(3) NULL");
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', NULL), (?, 'fixture', CURRENT_TIMESTAMP(3)), (?, 'fixture', CURRENT_TIMESTAMP(3))",
    [
      await suppressionHmac(PEOPLE.suppressed, SUPPRESSION_KEY),
      await suppressionHmac("lifted.person@example.test", SUPPRESSION_KEY),
      await suppressionHmac("lifted.member@example.test", SUPPRESSION_KEY),
    ],
  );
  await db.query(
    "INSERT INTO egghead_User (id, email, fields) VALUES ('u-lifted', 'lifted.member@example.test', JSON_OBJECT())",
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
    sourceRunSeq: z.string(),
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
    "SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId, hasLiveRailsSubscription, CAST(refreshedAt AS CHAR) AS refreshedAt, sourceRunId, CAST(sourceRunSeq AS CHAR) AS sourceRunSeq FROM egghead_LegacyIdentityIndex ORDER BY emailHmac, railsUserId",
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
    seq: z.string(),
  }),
);
async function runSeq(runId: string) {
  const run = (await runs()).find((candidate) => candidate.runId === runId);
  assert.ok(run);
  return Number(run.seq);
}
/** How a resuming process names a run it started earlier. The handle holds no
 * key; the key travels with the rows and the plan.
 */
async function startedOf(runId: string, refreshedAt: number) {
  return { runId, seq: await runSeq(runId), refreshedAt };
}
async function runs() {
  const [rows] = await db.query(
    "SELECT runId, inputSha256, rowCount, CAST(startedAt AS CHAR) AS startedAt, CAST(completedAt AS CHAR) AS completedAt, CAST(seq AS CHAR) AS seq FROM egghead_LegacyIdentityIndexRun AS run ORDER BY run.seq",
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
  // A lifted suppression with no account here starts nothing.
  ["lifted.person@example.test", { kind: "rails", reason: "suppressed" }],
  ["lifted.member@example.test", { kind: "existing_cb_account" }],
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
    SUPPRESSION_KEY,
  );
}

const loaderEnv = {
  ...keys,
  DATABASE_URL: schemaUrl.href,
  EGGHEAD_LEGACY_IDENTITY_LOAD_APPROVED: "true",
};
const target = databaseTarget(schemaUrl.href);

/** Time passes for one run, by the database clock only: its loader-supplied
 * startedAt (and so its run id) is untouched.
 */
async function ageRun(runId: string, ageMs: number) {
  const [result] = await db.query(
    "UPDATE egghead_LegacyIdentityIndexRun SET startedDbAt = UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND WHERE runId = ?",
    [ageMs * 1000, runId],
  );
  assert.equal(z.object({ affectedRows: z.number() }).parse(result).affectedRows, 1);
}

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
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /legacy_identity_load_failed: writer_failed/,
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
    [
      "--file",
      file,
      "--apply",
      "--expect-sha256",
      sha256,
      ...manifestArgs,
      "--confirm-target",
      target,
    ],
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
    legacyIdentityIndexWriter(db).completeRun(
      await startedOf(legacyIdentityRunId(sha256, startedAt), startedAt),
      KEY_FINGERPRINT,
      Date.now(),
    ),
    /index_run_abandoned/,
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
      [
        "--file",
        file,
        "--apply",
        "--expect-sha256",
        sha256,
        ...manifestArgs,
        "--confirm-target",
        wrong,
      ],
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
        ...manifestArgs,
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
      "egghead_LegacyIdentityErasure.railsIdHmac",
      "egghead_LegacyIdentityErasure.keyFingerprint",
      "egghead_LegacyIdentityIndex.emailHmac",
      "egghead_LegacyIdentityIndex.railsUserId",
      "egghead_LegacyIdentityIndex.hasLiveRailsSubscription",
      "egghead_LegacyIdentityIndex.refreshedAt",
      "egghead_LegacyIdentityIndex.sourceRunId",
      "egghead_LegacyIdentityIndex.sourceRunSeq",
      "egghead_LegacyIdentityIndexLock.id",
      "egghead_LegacyIdentityIndexLock.suppressionKeyFingerprint",
      "egghead_LegacyIdentityIndexLock.lastErasureAppliedAt",
      "egghead_LegacyIdentityIndexLock.lastErasureRunSha256",
      "egghead_LegacyIdentityIndexRun.runId",
      "egghead_LegacyIdentityIndexRun.inputSha256",
      "egghead_LegacyIdentityIndexRun.rowCount",
      "egghead_LegacyIdentityIndexRun.startedAt",
      "egghead_LegacyIdentityIndexRun.startedDbAt",
      "egghead_LegacyIdentityIndexRun.completedAt",
      "egghead_LegacyIdentityIndexRun.abandonedAt",
      "egghead_LegacyIdentityIndexRun.keyFingerprint",
      "egghead_LegacyIdentityIndexRun.exportCapturedAt",
      "egghead_LegacyIdentityIndexRun.seq",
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

void test("key mismatch: an index loaded under one key is never read or extended under another", async () => {
  // Routing with a different (valid) index key: the newest run's fingerprint
  // differs, so no index, never cb_new for the live Rails subscriber.
  const other = { ...ON, EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY };
  assert.deepEqual(await routeFor(PEOPLE.live, { env: other }), {
    kind: "rails",
    reason: "index_unavailable",
  });
  assert.deepEqual(await routeFor(PEOPLE.fresh, { env: other }), {
    kind: "rails",
    reason: "index_unavailable",
  });
  // The same index under its own key still routes normally.
  assert.deepEqual(await routeFor(PEOPLE.live), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // A run started under key A, resumed by a process holding key B, is refused.
  await sleep(1100);
  const startedAt = Date.now();
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), await plan(), {
      inputSha256: sha256,
      startedAt,
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /legacy_identity_load_failed: writer_failed/,
  );
  const runId = legacyIdentityRunId(sha256, startedAt);
  const otherKey = await legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY });
  const otherPlan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    otherKey,
    SUPPRESSION_KEY,
  );
  assert.notEqual(otherPlan.keyFingerprint, KEY_FINGERPRINT);
  // The original handle, as the key-A process holds it: reusing it with rows
  // and a plan hashed under key B is refused. The handle carries no key.
  const handle = await startedOf(runId, startedAt);
  const writer = legacyIdentityIndexWriter(db);
  const rowsBefore = await indexRows();
  await assert.rejects(writer.upsert(otherPlan.rows, handle), /index_key_mismatch/);
  await assert.rejects(
    writer.completeRun(handle, otherPlan.keyFingerprint, Date.now()),
    /index_key_mismatch/,
  );
  // One key-B row smuggled into an otherwise key-A batch: the whole batch is refused.
  const keyARows = (await plan()).rows;
  const [firstB] = otherPlan.rows;
  assert.ok(firstB);
  await assert.rejects(
    writer.upsert([...keyARows.slice(0, 1), firstB], handle),
    /index_key_mismatch/,
  );
  // Nothing was written under key B, and the run is still incomplete.
  assert.deepEqual(await indexRows(), rowsBefore);
  assert.equal((await runs()).find((run) => run.runId === runId)?.completedAt, null);
  abandonViaCli(runId);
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
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /legacy_identity_load_failed: writer_failed/,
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
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /legacy_identity_load_failed: writer_failed/,
  );
  // Single writer: run 3 cannot start while run 2 is open and young.
  const plan3 = await plan({ linkableLive: true });
  const run3Sha = "f".repeat(64);
  await sleep(1100);
  await assert.rejects(
    applyLegacyIdentityLoad(writer, plan3, {
      inputSha256: run3Sha,
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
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
    exportCapturedAt: Date.now(),
    batchSize: 2,
  });
  assert.equal(run3.stamped, EXPECTED_COUNTS.indexRows);
  assert.deepEqual(await routeFor(PEOPLE.linkable), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  // Run 2's process wakes up anyway, its clock now ahead of everyone's. It
  // can't write and can't complete: it was abandoned.
  const run2Started = await startedOf(run2, Date.now() + 3_600_000);
  await assert.rejects(writer.upsert(plan2.rows, run2Started), /index_run_abandoned/);
  await assert.rejects(
    writer.completeRun(run2Started, KEY_FINGERPRINT, Date.now() + 3_600_000),
    /index_run_abandoned/,
  );
  // Every run-3 row keeps run 3's seq, stamp and flag: still eligible, still live.
  const rows = await indexRows();
  assert.equal(rows.length, EXPECTED_COUNTS.indexRows);
  assert.ok(rows.every((row) => row.sourceRunId === run3.runId));
  assert.ok(rows.every((row) => row.sourceRunSeq === String(run3.seq)));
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

void test("expired un-abandoned run: its late writes can't regress newer rows, and its completion can't move the floor back", async () => {
  const writer = legacyIdentityIndexWriter(db);
  // Run 2 wrote one batch and stalled. It was never abandoned; once over 6
  // hours old by the database clock, it no longer blocks a new run.
  const startedRun2 = Date.now() - 60_000;
  const run2Sha = "a".repeat(64);
  const run2 = legacyIdentityRunId(run2Sha, startedRun2);
  const plan2 = await plan();
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), plan2, {
      inputSha256: run2Sha,
      startedAt: startedRun2,
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /legacy_identity_load_failed: writer_failed/,
  );
  await ageRun(run2, OPEN_RUN_BOUND_MS + 60_000);
  // Run 3 starts and writes every row (the linkable user is now live), not yet complete.
  const plan3 = await plan({ linkableLive: true });
  await sleep(1100);
  const run3 = await writer.startRun({
    runId: legacyIdentityRunId("b".repeat(64), Date.now()),
    inputSha256: "b".repeat(64),
    rowCount: plan3.rows.length,
    startedAt: Date.now(),
    exportCapturedAt: Date.now(),
    keyFingerprint: KEY_FINGERPRINT,
    suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
  });
  const run2Started = await startedOf(run2, startedRun2);
  assert.ok(run3.seq > run2Started.seq);
  await writer.upsert(plan3.rows, run3);
  // Run 2 resumes with a clock far ahead and rewrites every row. Nothing has
  // superseded it yet, so the batch runs, but seq ordering keeps run 3's rows.
  await writer.upsert(plan2.rows, { ...run2Started, refreshedAt: Date.now() + 3_600_000 });
  assert.equal(await writer.countRun(run3), EXPECTED_COUNTS.indexRows);
  await writer.completeRun(run3, KEY_FINGERPRINT, Date.now());
  // Now superseded: run 2 can neither write nor complete, whatever its clock says.
  await assert.rejects(
    writer.completeRun(run2Started, KEY_FINGERPRINT, Date.now() + 3_600_000),
    /index_run_superseded/,
  );
  await assert.rejects(writer.upsert(plan2.rows, run2Started), /index_run_superseded/);
  const floor = await legacyIdentityIndexReader(db).newestCompletedRun();
  assert.equal(floor?.seq, run3.seq);
  const rows = await indexRows();
  assert.ok(
    rows.filter((row) => row.sourceRunSeq === String(run3.seq)).length ===
      EXPECTED_COUNTS.indexRows,
  );
  assert.ok(!rows.some((row) => row.sourceRunId === run2));
  assert.deepEqual(await routeFor(PEOPLE.linkable), {
    kind: "rails",
    reason: "live_rails_subscription",
  });
  assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "cb_new" });
});

void test("email change: the old address's row is kept but ineligible, so it is no hit, never a link", async () => {
  const changed = await plan({ emailChanged: true });
  await sleep(1100);
  const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), changed, {
    inputSha256: "e".repeat(64),
    startedAt: Date.now(),
    exportCapturedAt: Date.now(),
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

/** Two loaders racing to start, each on its own connection at `level`. */
async function raceStarts(level: "READ COMMITTED" | "REPEATABLE READ", startedAt: number) {
  const connections = await Promise.all(
    [0, 1].map(() => mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" })),
  );
  try {
    const levels = await Promise.all(
      connections.map(async (connection) => {
        await connection.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
        const [rows] = await connection.query("SELECT @@transaction_isolation AS level");
        return z.array(z.object({ level: z.string() })).parse(rows)[0]?.level;
      }),
    );
    const expected = level.replace(" ", "-");
    assert.deepEqual(levels, [expected, expected]);
    console.info(`single-writer race: isolation ${levels.join(", ")}`);
    const shas = ["1".repeat(64), "2".repeat(64)];
    const attempts = await Promise.allSettled(
      connections.map((connection, index) => {
        const sha = shas[index] ?? "";
        return legacyIdentityIndexWriter(connection).startRun({
          runId: legacyIdentityRunId(sha, startedAt),
          inputSha256: sha,
          rowCount: 1,
          startedAt,
          exportCapturedAt: Date.now(),
          keyFingerprint: KEY_FINGERPRINT,
          suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
        });
      }),
    );
    const won = attempts.flatMap((attempt) =>
      attempt.status === "fulfilled" ? [attempt.value] : [],
    );
    const lost = attempts.flatMap((attempt) =>
      attempt.status === "rejected" ? [attempt.reason] : [],
    );
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    // The loser waited on the lock row, then saw the winner's open run.
    assert.ok(
      lost.every(
        (reason) => reason instanceof LegacyIdentityStoreFailed && reason.code === "index_run_open",
      ),
    );
    const [winner] = won;
    assert.ok(winner);
    abandonViaCli(winner.runId);
  } finally {
    await Promise.all(connections.map((connection) => connection.end()));
  }
}

void test("single writer: concurrent starts admit exactly one at READ COMMITTED and REPEATABLE READ", async () => {
  await raceStarts("READ COMMITTED", Date.now() + 10_000);
  await raceStarts("REPEATABLE READ", Date.now() + 20_000);
});

void test("open-run age is the database's clock, never the loader's", async () => {
  const writer = legacyIdentityIndexWriter(db);
  // A loader whose clock runs 7 hours behind starts a run. By the database
  // clock it just started, so it blocks a new start.
  const behind = Date.now() - OPEN_RUN_BOUND_MS - 3_600_000;
  const lagging = await writer.startRun({
    runId: legacyIdentityRunId("6".repeat(64), behind),
    inputSha256: "6".repeat(64),
    rowCount: 1,
    startedAt: behind,
    exportCapturedAt: Date.now(),
    keyFingerprint: KEY_FINGERPRINT,
    suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
  });
  await assert.rejects(
    writer.startRun({
      runId: legacyIdentityRunId("7".repeat(64), Date.now()),
      inputSha256: "7".repeat(64),
      rowCount: 1,
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      keyFingerprint: KEY_FINGERPRINT,
      suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
    }),
    /index_run_open/,
  );
  abandonViaCli(lagging.runId);
  // A run open past the bound by the database clock (left by a dead loader)
  // does not block, even though its loader stamped it with today's time.
  const stale = Date.now();
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, keyFingerprint, exportCapturedAt) VALUES (?, ?, 1, ?, UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND, ?, ?)",
    [
      legacyIdentityRunId("3".repeat(64), stale),
      "3".repeat(64),
      stale,
      (OPEN_RUN_BOUND_MS + 60_000) * 1000,
      KEY_FINGERPRINT,
      stale,
    ],
  );
  const fresh = Date.now() + 1000;
  await legacyIdentityIndexWriter(db).startRun({
    runId: legacyIdentityRunId("4".repeat(64), fresh),
    inputSha256: "4".repeat(64),
    rowCount: 1,
    startedAt: fresh,
    exportCapturedAt: Date.now(),
    keyFingerprint: KEY_FINGERPRINT,
    suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
  });
  abandonViaCli(legacyIdentityRunId("4".repeat(64), fresh));
});

/**
 * A batch of an older open run (past the bound, so a newer run could start)
 * passes its checks while the newer run is still open. At that moment, on
 * another connection, the newer run tries to complete. The batch holds the
 * lock row, so completion must wait: the older run's row can never land after
 * the newer run completed.
 */
async function raceBatchAgainstCompletion(
  level: "READ COMMITTED" | "REPEATABLE READ",
  tag: string,
) {
  const [batchConnection, completeConnection] = await Promise.all(
    [0, 1].map(() => mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" })),
  );
  if (!batchConnection || !completeConnection) throw new Error("connections");
  try {
    const levels = await mapInOrder([batchConnection, completeConnection], async (connection) => {
      await connection.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
      const [rows] = await connection.query("SELECT @@transaction_isolation AS level");
      return z.array(z.object({ level: z.string() })).parse(rows)[0]?.level;
    });
    const expected = level.replace(" ", "-");
    assert.deepEqual(levels, [expected, expected]);
    console.info(`batch-vs-completion race: isolation ${levels.join(", ")}`);
    // The older run: open, past the bound by the database clock.
    const olderSha = tag.repeat(64);
    const older = legacyIdentityRunId(olderSha, Date.now());
    await db.query(
      "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, keyFingerprint, exportCapturedAt) VALUES (?, ?, 1, ?, UTC_TIMESTAMP(3) - INTERVAL ? MICROSECOND, ?, ?)",
      [
        older,
        olderSha,
        Date.now(),
        (OPEN_RUN_BOUND_MS + 60_000) * 1000,
        KEY_FINGERPRINT,
        Date.now(),
      ],
    );
    const olderRun = await startedOf(older, Date.now() + 3_600_000);
    // The newer run starts normally: the older one no longer blocks it.
    const newerSha = String.fromCharCode(tag.charCodeAt(0) + 1).repeat(64);
    const newer = await legacyIdentityIndexWriter(db).startRun({
      runId: legacyIdentityRunId(newerSha, Date.now()),
      inputSha256: newerSha,
      rowCount: 0,
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      keyFingerprint: KEY_FINGERPRINT,
      suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
    });
    assert.ok(newer.seq > olderRun.seq);
    // A row only the older run knows about.
    const oldOnly: LegacyIdentityRow = {
      emailHmac: tag === "8" ? "c".repeat(64) : "d".repeat(64),
      railsUserId: parseRailsUserId(tag === "8" ? 9101 : 9102),
      hasLiveRailsSubscription: true,
      keyFingerprint: KEY_FINGERPRINT,
      suppressionKeyFingerprint: SUPPRESSION_FINGERPRINT,
      suppressionHmac: tag === "8" ? "e".repeat(64) : "f".repeat(64),
      railsIdMarker: tag === "8" ? "1".repeat(64) : "2".repeat(64),
      startedDeletion: "no",
    };
    let completion: Promise<void> | undefined;
    let completionSettled = false;
    let completedBeforeWrite: boolean | undefined;
    const paused: SqlQueryClient = {
      query: async (sql, values) => {
        if (sql.startsWith("INSERT INTO egghead_LegacyIdentityIndex (")) {
          // The batch has passed its checks. Now the newer run tries to complete.
          completion = legacyIdentityIndexWriter(completeConnection)
            .completeRun(newer, KEY_FINGERPRINT, Date.now())
            .finally(() => {
              completionSettled = true;
            });
          await Promise.race([completion.catch(() => undefined), sleep(750)]);
          completedBeforeWrite = completionSettled;
        }
        return batchConnection.query(sql, values);
      },
    };
    await legacyIdentityIndexWriter(paused).upsert([oldOnly], olderRun);
    assert.ok(completion);
    await completion;
    // Completion waited on the lock row the batch held: it never slipped in
    // between the batch's checks and its write.
    assert.equal(completedBeforeWrite, false);
    const floor = await legacyIdentityIndexReader(db).newestCompletedRun();
    assert.equal(floor?.seq, newer.seq);
    // The row landed before completion, with the older seq: below the floor.
    const landed = (await indexRows()).find((row) => row.emailHmac === oldOnly.emailHmac);
    assert.equal(landed?.sourceRunSeq, String(olderRun.seq));
    assert.ok(olderRun.seq < newer.seq);
    // Now superseded, the older run can't write again.
    await assert.rejects(
      legacyIdentityIndexWriter(db).upsert([oldOnly], olderRun),
      /index_run_superseded/,
    );
  } finally {
    await Promise.all([batchConnection.end(), completeConnection.end()]);
  }
}

void test("a batch and a completion never interleave, at READ COMMITTED and REPEATABLE READ", async () => {
  await raceBatchAgainstCompletion("READ COMMITTED", "8");
  await raceBatchAgainstCompletion("REPEATABLE READ", "a");
});

void test("a completion in the future beyond the stated skew is not freshness", async () => {
  const future = Date.now() + LEGACY_INDEX_MAX_SKEW_MS + 60_000;
  const runId = legacyIdentityRunId("5".repeat(64), future);
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint, exportCapturedAt) VALUES (?, ?, 0, ?, UTC_TIMESTAMP(3), ?, ?, ?)",
    [runId, "5".repeat(64), future - 1000, future, KEY_FINGERPRINT, future - 1000],
  );
  // Seqs here cross a digit boundary: newest must be numeric, not text order.
  const insertedSeq = await runSeq(runId);
  assert.ok(insertedSeq >= 10);
  assert.equal((await legacyIdentityIndexReader(db).newestCompletedRun())?.seq, insertedSeq);
  try {
    assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "rails", reason: "index_unavailable" });
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityIndexRun WHERE runId = ?", [runId]);
  }
  assert.deepEqual(await routeFor(PEOPLE.fresh), { kind: "cb_new" });
});

void test("erasure fence: a refresh never writes an address with an unlifted tombstone, even from a stale export", async () => {
  const key = await legacyIdentityKey(keys);
  const lateErasure = "late.erasure@example.test";
  const lifted = "lifted.person@example.test";
  const lines = exportLines().concat(
    [
      // Erased before the export: Lockjaw's source exclusion missed it.
      { railsUserId: 9301, email: PEOPLE.suppressed, hasLiveRailsSubscription: false },
      // Erased after the export was captured and planned: a stale file.
      { railsUserId: 9302, email: lateErasure, hasLiveRailsSubscription: false },
      // A lifted tombstone is no erasure: the row is written.
      { railsUserId: 9303, email: lifted, hasLiveRailsSubscription: false },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n")
      .concat("\n"),
  );
  const fenced = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(lines),
    key,
    SUPPRESSION_KEY,
  );
  const late = await suppressionHmac(lateErasure, SUPPRESSION_KEY);
  await db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, 'fixture', NULL)",
    [late],
  );
  try {
    await sleep(1100);
    const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), fenced, {
      inputSha256: "9".repeat(64),
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      batchSize: 2,
    });
    assert.equal(result.erasedWithheld, 2);
    assert.equal(result.stamped, fenced.rows.length - 2);
    assert.equal(result.upserted, fenced.rows.length - 2);
    const stored = new Set((await indexRows()).map((row) => row.emailHmac));
    const erasedHmacs = await Promise.all(
      [PEOPLE.suppressed, lateErasure].map((erased) => legacyIdentityHmac(erased, key)),
    );
    for (const erased of erasedHmacs) assert.equal(stored.has(erased), false);
    assert.equal(stored.has(await legacyIdentityHmac(lifted, key)), true);
    // Withheld rows never reach routing: the erased address is still parked by suppression.
    assert.deepEqual(await routeFor(PEOPLE.suppressed), { kind: "rails", reason: "suppressed" });
  } finally {
    await db.query("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [late]);
  }
});

/** Everything the server was asked on other connections while `work` ran. */
async function askedDuring<T>(work: () => T) {
  const asked = z.array(z.object({ statement: z.string() }));
  const setting = z.array(z.object({ enabled: z.number(), output: z.string() })).length(1);
  const [found] = await db.query(
    "SELECT @@GLOBAL.general_log AS enabled, @@GLOBAL.log_output AS output",
  );
  const old = setting.parse(found)[0];
  await db.query("SET GLOBAL log_output = 'TABLE'");
  await db.query("SET GLOBAL general_log = 1");
  const [now] = await db.query("SELECT CAST(NOW(6) AS CHAR) AS statement");
  let result;
  try {
    result = work();
  } finally {
    await db.query("SET GLOBAL general_log = ?", [old?.enabled ?? 0]);
    await db.query("SET GLOBAL log_output = ?", [old?.output ?? "FILE"]);
  }
  const [rows] = await db.query(
    "SELECT CONVERT(argument USING utf8mb4) AS statement FROM mysql.general_log WHERE command_type IN ('Query', 'Execute') AND event_time >= ? AND thread_id <> CONNECTION_ID() ORDER BY event_time",
    [asked.parse(now)[0]?.statement],
  );
  return { result, asked: asked.parse(rows).map(({ statement }) => statement) };
}

const blockedAt = (name: string) => `blocked.${name}@example.test`;
void test("blocked addresses: a living account there comes in, and every doubt keeps it out", async () => {
  const key = await legacyIdentityKey(keys);
  const DAY_AGO = "UTC_TIMESTAMP(3) - INTERVAL 1 DAY";
  const YEAR_AGO = "UTC_TIMESTAMP(3) - INTERVAL 1 YEAR";
  const said = { canContact: true, ownOptOut: false };
  type Reason = keyof typeof expected | "comeIn";
  const expected = {
    notStated: 3,
    contactOff: 5,
    ownOptOut: 1,
    otherBlock: 3,
    blockedSince: 2,
    deletionMark: 1,
  };
  // Every address is blocked: source, since when, deleted again when, and what the export says.
  const people: readonly [string, Reason, string, string, string, object | object[], number?][] = [
    ["mailkick", "comeIn", "rails_mailkick", DAY_AGO, "NULL", said],
    // One account with a running plan, at two addresses.
    ["plan-from", "comeIn", "rails_mailkick", DAY_AGO, "NULL", said],
    ["plan-to", "comeIn", "rails_mailkick", DAY_AGO, "NULL", said],
    ["confirmed", "comeIn", "confirmed_erasure", YEAR_AGO, DAY_AGO, said],
    ["two", "comeIn", "rails_mailkick", DAY_AGO, "NULL", said, 2],
    ["says-nothing", "notStated", "rails_mailkick", YEAR_AGO, "NULL", {}],
    ["no-opt-out", "notStated", "rails_mailkick", YEAR_AGO, "NULL", { canContact: true }],
    ["no-contact", "notStated", "rails_mailkick", YEAR_AGO, "NULL", { ownOptOut: false }],
    // A deletion on the old site begins with the opt-out, turns contact off, and only then
    // takes the address. However old the block is, this can be one that stopped halfway.
    [
      "began",
      "ownOptOut",
      "rails_mailkick",
      YEAR_AGO,
      "NULL",
      { canContact: true, ownOptOut: true },
    ],
    [
      "halfway",
      "contactOff",
      "rails_mailkick",
      YEAR_AGO,
      "NULL",
      { canContact: false, ownOptOut: true },
    ],
    // Two accounts at one address: a doubt about the second is one about both.
    [
      "one-of-two",
      "contactOff",
      "rails_mailkick",
      YEAR_AGO,
      "NULL",
      [said, { canContact: false, ownOptOut: false }],
      2,
    ],
    // One account on two lines: the other address's line has the doubt.
    ["moved-from", "contactOff", "rails_mailkick", YEAR_AGO, "NULL", said],
    [
      "moved-to",
      "contactOff",
      "rails_mailkick",
      YEAR_AGO,
      "NULL",
      { canContact: false, ownOptOut: false },
    ],
    ["never", "otherBlock", "support_do_not_contact", YEAR_AGO, "NULL", said],
    ["asked-here", "otherBlock", "cb_native_request", YEAR_AGO, "NULL", said],
    ["new-source", "otherBlock", "something_new", YEAR_AGO, "NULL", said],
    ["just-now", "blockedSince", "rails_mailkick", "UTC_TIMESTAMP(3)", "NULL", said],
    ["again", "blockedSince", "rails_mailkick", YEAR_AGO, "UTC_TIMESTAMP(3)", said],
    ["marked", "deletionMark", "rails_mailkick", YEAR_AGO, "NULL", said],
  ];
  const lines = people.flatMap(([name, , , , , fields, accounts = 1], index) =>
    Array.from({ length: accounts }, (_, account) => ({
      railsUserId: name.startsWith("moved-")
        ? 9599
        : name.startsWith("plan-")
          ? 9598
          : 9400 + index * 10 + account,
      email: blockedAt(name),
      // One of those who come in, and one who doesn't.
      hasLiveRailsSubscription:
        name === "confirmed" || name === "began" || /^(plan|moved)-/.test(name),
      ...(Array.isArray(fields) ? fields[account] : fields),
    })),
  );
  const marked = lines.find((line) => line.email === blockedAt("marked"))?.railsUserId;
  const text = exportLines() + lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
  const loaded = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(text),
    key,
    SUPPRESSION_KEY,
  );
  const hmacs = await Promise.all(
    people.map(([name]) => suppressionHmac(blockedAt(name), SUPPRESSION_KEY)),
  );
  await mapInOrder(people, async ([name, , source, since, again]) =>
    db.query(
      `INSERT INTO egghead_ErasureSuppression (hmac, source, createdAt, reErasedAt) VALUES (?, ?, ${since}, ${again})`,
      [await suppressionHmac(blockedAt(name), SUPPRESSION_KEY), source],
    ),
  );
  await db.query(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
    [await legacyRailsIdMarker(String(marked), key), KEY_FINGERPRINT],
  );
  try {
    const blocked = { comeIn: 6, ...expected };
    const stored = [await indexRows(), await runs()];
    const captured = Date.now();
    assert.deepEqual(await previewLegacyIdentityLoad(db, loaded, captured), {
      blocked,
      sharedAddresses: 1,
      // Accounts, not rows.
      comeInWithPlan: 2,
      stayOutWithPlan: 2,
    });
    // The same through the operator's dry run, which writes nothing.
    const path = join(dir, "blocked.jsonl");
    writeFileSync(path, text, { mode: 0o600 });
    const manifest = join(dir, "blocked.manifest.json");
    const textSha = exportFileSha256(readFileSync(path));
    writeFileSync(manifest, manifestFor(textSha), { mode: 0o600 });
    const pinned = [
      "--manifest",
      manifest,
      "--expect-manifest-sha256",
      exportFileSha256(readFileSync(manifest)),
    ];
    const dryRun = () => {
      const dry = runLoader(["--file", path, ...pinned, "--confirm-target", target], loaderEnv);
      logs.push(dry.stdout, dry.stderr);
      return dry;
    };
    const { result: dry, asked } = await askedDuring(dryRun);
    // A whole load takes minutes, and PlanetScale ends a transaction after 20 seconds. So
    // there is none, and nothing but reads.
    assert.ok(asked.some((sql) => sql.includes("egghead_ErasureSuppression")));
    assert.deepEqual(
      asked.filter((sql) => !/^SELECT /i.test(sql) || / FOR (SHARE|UPDATE)/i.test(sql)),
      [],
    );
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(JSON.parse(dry.stdout), {
      mode: "dry-run",
      sha256: textSha,
      ...loaded.counts,
      blocked,
      sharedAddresses: 1,
      comeInWithPlan: 2,
      stayOutWithPlan: 2,
      writes: 0,
    });
    // Without the capture time nobody can say which blocks are older than the export.
    const unpinned = runLoader(["--file", path, "--confirm-target", target], loaderEnv);
    logs.push(unpinned.stdout, unpinned.stderr);
    assert.notEqual(unpinned.status, 0);
    assert.match(unpinned.stderr, /manifest_unpinned/);
    assert.deepEqual([await indexRows(), await runs()], stored);

    // What the database had against it is a number, and nothing else.
    await db.query("RENAME TABLE egghead_ErasureSuppression TO elsewhere");
    const lost = dryRun();
    await db.query("RENAME TABLE elsewhere TO egghead_ErasureSuppression");
    assert.deepEqual(
      [lost.status, lost.stdout, lost.stderr.trim()],
      [1, "", "legacy_identity_load_failed: index_preview_failed (database error 1146)"],
    );

    // A mark of another key can't be compared, so the load refuses, and its dry run too.
    await db.query(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
      ["e".repeat(64), "f".repeat(64)],
    );
    await assert.rejects(
      previewLegacyIdentityLoad(db, loaded, captured),
      /index_marker_key_mismatch/,
    );
    const foreign = dryRun();
    assert.equal(foreign.status, 1);
    assert.match(foreign.stderr, /index_marker_key_mismatch/);
    await db.query("DELETE FROM egghead_LegacyIdentityErasure WHERE keyFingerprint = ?", [
      "f".repeat(64),
    ]);

    // The load does what its dry run said, also when one address's rows are in two batches.
    await sleep(1100);
    const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), loaded, {
      inputSha256: textSha,
      startedAt: Date.now(),
      exportCapturedAt: captured,
      batchSize: 3,
    });
    assert.deepEqual(result.blocked, blocked);
    assert.equal(result.erasedWithheld, 15);
    assert.equal(result.stamped, loaded.rows.length - 15);
    const run = result.runId;
    const written = new Set(
      (await indexRows()).filter((row) => row.sourceRunId === run).map((row) => row.emailHmac),
    );
    assert.deepEqual(
      await mapInOrder(people, async ([name, why]) => [
        name,
        written.has(await legacyIdentityHmac(blockedAt(name), key)) ? "comeIn" : why,
      ]),
      people.map(([name, why]) => [name, why]),
    );
    // Being in the index opens nothing by itself.
    assert.deepEqual(
      await mapInOrder(people, ([name]) => routeFor(blockedAt(name))),
      people.map(() => ({ kind: "rails", reason: "suppressed" })),
    );
  } finally {
    await db.query("DELETE FROM egghead_ErasureSuppression WHERE hmac IN (?)", [hmacs]);
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
    await db.query(
      "DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId BETWEEN 9400 AND 9599",
    );
  }
});

const markerSchema = z.array(z.object({ railsIdHmac: z.string(), keyFingerprint: z.string() }));
async function markers() {
  const [rows] = await db.query(
    "SELECT railsIdHmac, keyFingerprint FROM egghead_LegacyIdentityErasure ORDER BY railsIdHmac",
  );
  return markerSchema.parse(rows);
}

void test("erased Rails id markers: a refresh withholds a marked Rails id under any address, and refuses a foreign generation", async () => {
  const key = await legacyIdentityKey(keys);
  const erasedId = RAILS_IDS.linkable;
  await db.query(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
    [await legacyRailsIdMarker(String(erasedId), key), KEY_FINGERPRINT],
  );
  try {
    // Rails scrambled the erased user's address; the stale export still carries the id.
    const stale = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(
        exportLines().concat(
          JSON.stringify({
            railsUserId: erasedId,
            email: "scrambled-91c2@deleted.example.test",
            hasLiveRailsSubscription: false,
          }) + "\n",
        ),
      ),
      key,
      SUPPRESSION_KEY,
    );
    const marked = stale.rows.filter((row) => row.railsUserId === String(erasedId)).length;
    assert.ok(marked >= 2);
    const writer = legacyIdentityIndexWriter(db);
    await sleep(1100);
    const result = await applyLegacyIdentityLoad(writer, stale, {
      inputSha256: "8".repeat(64),
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      batchSize: 3,
    });
    assert.equal(result.erasedWithheld, marked);
    const written = await indexRows();
    const run = (await runs()).at(-1);
    assert.ok(run);
    assert.equal(
      written.some((row) => row.sourceRunId === run.runId && row.railsUserId === String(erasedId)),
      false,
    );
    // A marker of another key generation: every batch refuses until markers rotate.
    await db.query(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
      ["e".repeat(64), "f".repeat(64)],
    );
    await sleep(1100);
    await assert.rejects(
      applyLegacyIdentityLoad(writer, stale, {
        inputSha256: "7".repeat(64),
        startedAt: Date.now(),
        exportCapturedAt: Date.now(),
        batchSize: 3,
      }),
      /index_marker_key_mismatch/,
    );
    const open = (await runs()).at(-1);
    assert.ok(open);
    abandonViaCli(open.runId);
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  }
});

void test("marker rotation: every marker is re-digested under the new key, or nothing changes", async () => {
  const previous = await legacyIdentityKey(keys);
  const next = await legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY });
  const nextFingerprint = await legacyIdentityKeyFingerprint(next);
  const erased = ["12", "4093"];
  await db.query(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES ?",
    [
      await Promise.all(
        erased.map(async (id) => [await legacyRailsIdMarker(id, previous), KEY_FINGERPRINT]),
      ),
    ],
  );
  try {
    const writer = legacyIdentityIndexWriter(db);
    const stored = await writer.markersOf(KEY_FINGERPRINT);
    assert.equal(stored.length, 2);
    // A bound below an erased id cannot match every marker: refused, nothing written.
    await assert.rejects(
      planMarkerRotation({ previous, next, maxRailsUserId: 4000, stored }),
      /marker_rotation_incomplete/,
    );
    // A plan that misses a stored marker is refused by the store too.
    const full = await planMarkerRotation({ previous, next, maxRailsUserId: 5000, stored });
    await assert.rejects(
      writer.rotateMarkers({ ...full, pairs: full.pairs.slice(1) }),
      /index_marker_rotation_incomplete/,
    );
    assert.deepEqual(
      (await markers()).map((row) => row.keyFingerprint),
      [KEY_FINGERPRINT, KEY_FINGERPRINT],
    );
    // Refused before any write: the same key twice, or no usable bound.
    const rotation = ["--rotate-markers", "--sealed-run", "none"];
    const refused = [
      runLoader([...rotation, "--max-rails-user-id", "5000", "--confirm-target", target], {
        ...loaderEnv,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS: LEGACY_KEY,
      }),
      runLoader([...rotation, "--max-rails-user-id", "0", "--confirm-target", target], {
        ...loaderEnv,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS: LEGACY_KEY,
      }),
    ];
    for (const run of refused) logs.push(run.stdout, run.stderr);
    assert.deepEqual(
      refused.map((run) => [
        run.status,
        /rotation_same_key|max_rails_user_id_invalid/.exec(run.stderr)?.[0],
      ]),
      [
        [1, "rotation_same_key"],
        [1, "max_rails_user_id_invalid"],
      ],
    );
    // Through the operator CLI: approved, target-confirmed, counts only.
    const rotated = runLoader(
      [...rotation, "--max-rails-user-id", "5000", "--confirm-target", target],
      {
        ...loaderEnv,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY_PREVIOUS: LEGACY_KEY,
      },
    );
    logs.push(rotated.stdout, rotated.stderr);
    assert.equal(rotated.status, 0, rotated.stderr);
    assert.deepEqual(JSON.parse(rotated.stdout), { mode: "rotate-markers", rotated: 2 });
    const rotatedRows = await markers();
    assert.deepEqual(
      rotatedRows.map((row) => row.railsIdHmac),
      (await Promise.all(erased.map((id) => legacyRailsIdMarker(id, next)))).toSorted(),
    );
    assert.ok(rotatedRows.every((row) => row.keyFingerprint === nextFingerprint));
    // The previous key can no longer write: its batches see a foreign generation.
    const stalePlan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(exportLines()),
      previous,
      SUPPRESSION_KEY,
    );
    await sleep(1100);
    await assert.rejects(
      applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), stalePlan, {
        inputSha256: "6".repeat(64),
        startedAt: Date.now(),
        exportCapturedAt: Date.now(),
        batchSize: 50,
      }),
      /index_marker_key_mismatch/,
    );
    const open = (await runs()).at(-1);
    assert.ok(open);
    abandonViaCli(open.runId);
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  }
});

void test("suppression key proof: a loader refuses until the erasure pass has proven its key, and refuses a different key", async () => {
  const key = await legacyIdentityKey(keys);
  const planWith = (suppressionKey: string) =>
    planLegacyIdentityLoad(parseLegacyIdentityExport(exportLines()), key, suppressionKey);
  const runsBefore = await runs();
  const attempt = async (suppressionKey: string) => {
    await sleep(1100);
    return applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), await planWith(suppressionKey), {
      inputSha256: "5".repeat(64),
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      batchSize: 50,
    });
  };
  // A wrong but non-empty key: it would read no tombstones at all.
  await assert.rejects(
    attempt("not-the-erasure-suppression-key"),
    /index_suppression_key_mismatch/,
  );
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = NULL WHERE id = 1",
  );
  try {
    await assert.rejects(attempt(SUPPRESSION_KEY), /index_suppression_key_unproven/);
  } finally {
    await db.query(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
      [SUPPRESSION_FINGERPRINT],
    );
  }
  // A recorded key with no erasure stamp is not proven either.
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt = NULL WHERE id = 1",
  );
  try {
    await assert.rejects(attempt(SUPPRESSION_KEY), /index_suppression_key_unproven/);
  } finally {
    await db.query(
      "UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt = 1 WHERE id = 1",
    );
  }
  // Refused at start, under the lock: no run was opened, nothing to abandon.
  assert.deepEqual(await runs(), runsBefore);
});

void test("export manifest: apply needs a pinned Lockjaw manifest for this export with an exact capture time", async () => {
  const runsBefore = await runs();
  const write = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text, { mode: 0o600 });
    return [path, exportFileSha256(readFileSync(path))] as const;
  };
  const [otherExport, otherSha] = write("other.manifest.json", manifestFor("0".repeat(64)));
  const [loose, looseSha] = write(
    "loose.manifest.json",
    manifestFor(sha256, "2026-12-14T10:00:00Z"),
  );
  const [impossible, impossibleSha] = write(
    "impossible.manifest.json",
    manifestFor(sha256, "2026-02-30T10:00:00.000Z"),
  );
  const [extra, extraSha] = write(
    "extra.manifest.json",
    JSON.stringify({ ...JSON.parse(manifestFor(sha256)), note: "x" }),
  );
  const cases: readonly [readonly string[], string][] = [
    [[], "manifest_unpinned"],
    [["--manifest", manifestFile], "manifest_unpinned"],
    [
      ["--manifest", manifestFile, "--expect-manifest-sha256", "0".repeat(64)],
      "manifest_sha_mismatch",
    ],
    [["--manifest", otherExport, "--expect-manifest-sha256", otherSha], "manifest_export_mismatch"],
    [["--manifest", loose, "--expect-manifest-sha256", looseSha], "manifest_invalid"],
    [["--manifest", extra, "--expect-manifest-sha256", extraSha], "manifest_invalid"],
    [["--manifest", impossible, "--expect-manifest-sha256", impossibleSha], "manifest_invalid"],
  ];
  const results = cases.map(([args]) =>
    runLoader(
      ["--file", file, "--apply", "--expect-sha256", sha256, ...args, "--confirm-target", target],
      loaderEnv,
    ),
  );
  for (const run of results) logs.push(run.stdout, run.stderr);
  assert.deepEqual(
    results.map((run) => [run.status, /manifest_[a-z_]+/.exec(run.stderr)?.[0]]),
    cases.map(([, code]) => [1, code]),
  );
  assert.deepEqual(await runs(), runsBefore);
});

void test("stale export: a run refuses an export captured before the last recorded erasure, at start and on every batch", async () => {
  const key = await legacyIdentityKey(keys);
  const stalePlan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(exportLines()),
    key,
    SUPPRESSION_KEY,
  );
  const writer = legacyIdentityIndexWriter(db);
  const stamp = (at: string) =>
    db.query("UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt = ? WHERE id = 1", [
      at,
    ]);
  const runsBefore = await runs();
  try {
    // An erasure recorded now: an export captured a minute ago predates it.
    await stamp(String(Date.now()));
    await sleep(1100);
    await assert.rejects(
      applyLegacyIdentityLoad(writer, stalePlan, {
        inputSha256: "3".repeat(64),
        startedAt: Date.now(),
        batchSize: 50,
        exportCapturedAt: Date.now() - 60_000,
      }),
      /index_export_predates_erasure/,
    );
    // Within the skew bound after it is still too close to call.
    await assert.rejects(
      applyLegacyIdentityLoad(writer, stalePlan, {
        inputSha256: "3".repeat(64),
        startedAt: Date.now(),
        batchSize: 50,
        exportCapturedAt: Date.now() + 60_000,
      }),
      /index_export_predates_erasure/,
    );
    assert.deepEqual(await runs(), runsBefore);
    // A run started against an old stamp; an erasure lands before its first batch.
    await stamp("1");
    await sleep(1100);
    const started = await writer.startRun({
      runId: legacyIdentityRunId("3".repeat(64), Date.now()),
      inputSha256: "3".repeat(64),
      rowCount: stalePlan.rows.length,
      startedAt: Date.now(),
      exportCapturedAt: Date.now(),
      keyFingerprint: stalePlan.keyFingerprint,
      suppressionKeyFingerprint: stalePlan.suppressionKeyFingerprint,
    });
    await stamp(String(Date.now()));
    await assert.rejects(writer.upsert(stalePlan.rows, started), /index_export_predates_erasure/);
    abandonViaCli(started.runId);
  } finally {
    await stamp("1");
  }
});

const DAY = 24 * 60 * 60 * 1000;
let sealLoads = 0;
/** One load through the real loader code, completed. */
async function completedLoad(loaded: Awaited<ReturnType<typeof plan>>) {
  await sleep(1100);
  return applyLegacyIdentityLoad(legacyIdentityIndexWriter(db), loaded, {
    inputSha256: exportFileSha256(`seal-${++sealLoads}`),
    startedAt: Date.now(),
    exportCapturedAt: Date.now(),
    batchSize: 2,
  });
}
/** Every person's route on a day after the load, with the seal naming `runId`. */
const sealedRoutes = (runId: string | undefined, days: number, oldPlan = true) =>
  withEnv({ ...ON, [LEGACY_INDEX_SEAL_ENV]: runId }, () =>
    mapInOrder(HEALTHY, async ([email]) => {
      const readers = mysqlSignupRouteReaders(db);
      return resolveSignupRoute(
        { emailNormalized: email.trim().toLowerCase(), now: Date.now() + days * DAY },
        // Stripe and the import are asked elsewhere (old-plan.test.ts).
        readers.seal
          ? { ...readers, seal: { ...readers.seal, hasRunningOldPlan: async () => oldPlan } }
          : readers,
      );
    }),
  );
const ALL_HEALTHY = HEALTHY.map(([, expected]) => expected);
const UNAVAILABLE = HEALTHY.map(([, expected]) =>
  expected.kind === "rails" && expected.reason === "suppressed"
    ? expected
    : { kind: "rails", reason: "index_unavailable" },
);
const sealReceipt = z.object({
  ok: z.boolean(),
  exportTakenAt: z.string().nullable(),
  leftOut: z.number(),
  leftOutSinceLastLoad: z.number(),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
  rows: z.number(),
  missing: z.number(),
  marked: z.number(),
  erasures: z.number(),
  deletedPeople: z.number(),
  deletedRows: z.number(),
  setting: z.string().optional(),
  daily: z.string().optional(),
});
/** The operator's check, run as they run it: read-only, and without the load's approval. */
function checkSeal(args: readonly string[], env: Record<string, string> = {}) {
  const run = runLoader([...args, "--confirm-target", target], {
    ...keys,
    DATABASE_URL: schemaUrl.href,
    EGGHEAD_DB_READ_ONLY: "true",
    ...env,
  });
  logs.push(run.stdout, run.stderr);
  assert.equal(run.stderr, "");
  const receipt = sealReceipt.parse(JSON.parse(run.stdout));
  assert.equal(run.status, receipt.ok ? 0 : 1);
  return receipt;
}
const CONFIRMED = {
  missing: "--expect-missing",
  marked: "--expect-marked",
  leftOut: "--expect-left-out",
  since: "--expect-left-out-since-last-load",
} as const;
/** How the first check confirms what it can't explain. */
const confirming = (counts: Partial<Record<keyof typeof CONFIRMED, number>>) =>
  Object.entries(CONFIRMED).flatMap(([name, flag]) =>
    Object.entries(counts).flatMap(([given, count]) =>
      given === name ? [flag, String(count)] : [],
    ),
  );
/** What the operator has to confirm about this load, counted from the rows: its marks, the
 * people whose rows were all written before it, and those the load before still had. */
async function facing(seq: number) {
  const [completed] = await db.query(
    "SELECT CAST(seq AS CHAR) AS seq FROM egghead_LegacyIdentityIndexRun WHERE completedAt IS NOT NULL",
  );
  const earlier = z
    .array(z.object({ seq: z.string() }))
    .parse(completed)
    .map((run) => Number(run.seq))
    .filter((each) => each < seq);
  const stored = await indexRows();
  const seen = new Map<string, number>();
  for (const row of stored)
    seen.set(row.railsUserId, Math.max(seen.get(row.railsUserId) ?? 0, Number(row.sourceRunSeq)));
  const gone = [...seen.values()].filter((newest) => newest < seq);
  return {
    marked: stored.filter(
      (row) => Number(row.sourceRunSeq) >= seq && row.hasLiveRailsSubscription === 1,
    ).length,
    leftOut: gone.length,
    since: gone.filter((newest) => newest >= Math.max(0, ...earlier)).length,
  };
}
/** What the deletion pass does to one person: rows by Rails id and address, then a mark. */
async function erase(railsUserId: number, email: string) {
  const key = await legacyIdentityKey(keys);
  await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = ? OR emailHmac = ?", [
    railsUserId,
    await legacyIdentityHmac(email, key),
  ]);
  await db.query(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
    [await legacyRailsIdMarker(String(railsUserId), key), KEY_FINGERPRINT],
  );
}

void test("sealed: every route is the same on day 0, day 4 and day 400, and without the seal it closes after 72 hours", async () => {
  // Every completed load the suite made before this one is older: the seal ignores them.
  const load = await completedLoad(await plan());
  assert.deepEqual(await sealedRoutes(undefined, 0), ALL_HEALTHY);
  // Unsealed, the mark is the answer, whatever Stripe would say.
  assert.deepEqual(await sealedRoutes(undefined, 0, false), ALL_HEALTHY);
  assert.deepEqual(await sealedRoutes(undefined, 4), UNAVAILABLE);
  await mapInOrder([0, 4, 400], async (days) => {
    assert.deepEqual(await sealedRoutes(load.runId, days), ALL_HEALTHY, `day ${days}`);
  });
  // The mark's plan is over by then: the person has an account here, so they use it.
  const [over] = await sealedRoutes(load.runId, 400, false).then((routes) =>
    routes.filter((_, index) => HEALTHY[index]?.[0] === PEOPLE.live),
  );
  assert.deepEqual(over, { kind: "existing_cb_account" });
});

void test("sealed: a typo, a load that never finished, an abandoned one or another key seals nothing", async (t) => {
  const alarms: unknown[] = [];
  t.mock.method(console, "error", (line: unknown) => alarms.push(line));
  const load = await completedLoad(await plan());
  await sleep(1100);
  const startedAt = Date.now();
  await assert.rejects(
    applyLegacyIdentityLoad(crashingAfter(1), await plan(), {
      inputSha256: sha256,
      startedAt,
      exportCapturedAt: Date.now(),
      batchSize: 2,
    }),
    /writer_failed/,
  );
  const unfinished = legacyIdentityRunId(sha256, startedAt);
  const wrong = ["1", "", load.runId.slice(0, -1), `${load.runId.slice(0, -8)}00000000`];
  const refused = async (names: readonly string[]) =>
    mapInOrder(names, async (name) => {
      assert.deepEqual(await sealedRoutes(name, 4), UNAVAILABLE, name);
      // Sales go on while the daily load runs, whatever the setting says.
      assert.deepEqual(await sealedRoutes(name, 0), ALL_HEALTHY, name);
      alarms.length = 0;
      // Nor does the mark become a question.
      assert.deepEqual(await sealedRoutes(name, 0, false), ALL_HEALTHY, name);
      assert.ok(alarms.length > 0);
      for (const line of alarms)
        assert.equal(
          line,
          '[egghead-subscriptions] alert=signup-index-seal-unknown {"cause":"no_completed_run"}',
        );
    });
  await refused([...wrong, unfinished]);
  assert.ok(checkSeal(["--check-seal", unfinished]).problems.includes("run_not_completed"));
  // Its first rows are in the table and count too, so the good load isn't the last one.
  const known = confirming(await facing(load.seq));
  const beside = () => checkSeal(["--check-seal", load.runId, ...known]).problems;
  assert.deepEqual(beside(), ["newer_run"]);
  // Only a finished load can explain in a trial that marks are gone. This one didn't finish.
  const day = checkSeal(["--check-seal", load.runId, ...known, "--trial"]);
  const oneMarkGone = (day.daily ?? "").replace(
    `--expect-marked ${day.marked}`,
    `--expect-marked ${day.marked + 1}`,
  );
  const inTrial = () => {
    const { problems, warnings } = checkSeal(oneMarkGone.split(" "));
    return [problems, warnings];
  };
  assert.deepEqual(inTrial(), [["marks_missing"], ["newer_run"]]);
  abandonViaCli(unfinished);
  assert.deepEqual(inTrial(), [["marks_missing"], ["newer_run"]]);
  assert.deepEqual(beside(), ["newer_run"]);
  await refused([unfinished]);
  // The right load, under a key the web app doesn't have.
  assert.deepEqual(
    await withEnv(
      {
        ...ON,
        EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY,
        [LEGACY_INDEX_SEAL_ENV]: load.runId,
      },
      () =>
        resolveSignupRoute(
          { emailNormalized: PEOPLE.fresh, now: Date.now() },
          mysqlSignupRouteReaders(db),
        ),
    ),
    { kind: "rails", reason: "index_unavailable" },
  );
  assert.deepEqual(
    checkSeal(["--check-seal", load.runId, ...known], {
      EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: OTHER_INDEX_KEY,
    }).problems,
    ["key_mismatch", "newer_run"],
  );
  assert.deepEqual(checkSeal(["--check-seal", wrong[3] ?? ""]).problems, ["run_unknown"]);
});

void test("sealed: a later load from an older or shorter file hides nobody, and a moved address needs the last load named", async () => {
  const load = await completedLoad(await plan());
  const full = await plan();
  // One person only: without the seal, everybody else would be a stranger.
  const short = await completedLoad({ ...full, rows: full.rows.slice(0, 1) });
  const strangers = await sealedRoutes(undefined, 0);
  assert.notDeepEqual(strangers, ALL_HEALTHY);
  assert.deepEqual(await sealedRoutes(load.runId, 400), ALL_HEALTHY);
  assert.ok(short.seq > load.seq);
  const known = confirming(await facing(load.seq));
  assert.deepEqual(checkSeal(["--check-seal", load.runId, ...known]).problems, ["newer_run"]);
  const trial = checkSeal(["--check-seal", load.runId, ...known, "--trial"]);
  assert.deepEqual([trial.ok, trial.warnings], [true, ["newer_run"]]);
  // The short one is whole by its own count. Only the older loads know who it lacks.
  const people = new Set(full.rows.map((row) => row.railsUserId)).size;
  const lacking = await facing(short.seq);
  assert.equal(lacking.since, people - 1);
  const alone = checkSeal(["--check-seal", short.runId]);
  assert.deepEqual(
    [alone.ok, alone.problems, alone.missing, alone.leftOut, alone.leftOutSinceLastLoad],
    [
      false,
      ["marks_unconfirmed", "people_left_out", "people_left_out_since_last_load"],
      0,
      lacking.leftOut,
      people - 1,
    ],
  );
  // The same short file once more: the load before didn't have them either. The total does.
  const twice = await completedLoad({ ...full, rows: full.rows.slice(0, 1) });
  const again = checkSeal([
    "--check-seal",
    twice.runId,
    ...confirming({ marked: (await facing(twice.seq)).marked }),
  ]);
  assert.deepEqual(
    [again.problems, again.leftOut, again.leftOutSinceLastLoad],
    [["people_left_out"], lacking.leftOut, 0],
  );

  // Someone changed their address on Rails, and another person took the old one. With the
  // older load named, the old row counts beside the new one: two people, so nobody is sold
  // to. The last load names one.
  const taken = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(
      exportLines({ emailChanged: true }).concat(
        `${JSON.stringify({ railsUserId: 7900, email: PEOPLE.linkable, hasLiveRailsSubscription: false })}\n`,
      ),
    ),
    await legacyIdentityKey(keys),
    SUPPRESSION_KEY,
  );
  const last = await completedLoad(taken);
  const linkable = async (runId: string) =>
    (await sealedRoutes(runId, 400))[HEALTHY.findIndex(([email]) => email === PEOPLE.linkable)];
  assert.deepEqual(await linkable(load.runId), { kind: "rails", reason: "ambiguous_index" });
  assert.deepEqual(await linkable(last.runId), {
    kind: "cb_link",
    railsUserId: parseRailsUserId(7900),
  });
});

void test("sealed: a later load or a stray write that takes a mark away is told apart", async () => {
  await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  const load = await completedLoad(await plan({ linkableLive: true }));
  const known = confirming(await facing(load.seq));
  const sealed = checkSeal(["--check-seal", load.runId, ...known]);
  const trial = checkSeal(["--check-seal", load.runId, ...known, "--trial"]);
  const again = (receipt: typeof sealed) => {
    const { ok, problems, warnings } = checkSeal(receipt.daily?.split(" ") ?? []);
    return { ok, problems, warnings };
  };
  assert.deepEqual(again(sealed), { ok: true, problems: [], warnings: [] });
  // Every row is still there, and one of them says now that nobody pays.
  const setMark = (mark: number) =>
    db.query(
      "UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = ? WHERE railsUserId = ?",
      [mark, RAILS_IDS.linkable],
    );
  await setMark(0);
  assert.deepEqual(again(sealed), { ok: false, problems: ["marks_missing"], warnings: [] });
  assert.deepEqual(again(trial), { ok: false, problems: ["marks_missing"], warnings: [] });
  await setMark(1);
  assert.equal(again(sealed).ok, true);

  // The next day's load: that plan has ended on Rails.
  await completedLoad(await plan());
  assert.deepEqual(again(trial), {
    ok: false,
    problems: ["marks_changed"],
    warnings: ["newer_run"],
  });
  assert.deepEqual(again(sealed), {
    ok: false,
    problems: ["marks_missing", "newer_run"],
    warnings: [],
  });
});

void test("sealed: an export that lost its marks is whole in every other way, and doesn't pass", async () => {
  await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  const good = await completedLoad(await plan());
  const { marked } = await facing(good.seq);
  assert.ok(marked > 0);
  const full = await plan();
  const load = await completedLoad({
    ...full,
    rows: full.rows.map((row) => Object.assign({}, row, { hasLiveRailsSubscription: false })),
  });
  // Whoever pays on Rails and has no account here would be a new buyer.
  const { leftOut, since } = await facing(load.seq);
  assert.equal(since, 0);
  const check = (marks: readonly string[]) => {
    const args = ["--check-seal", load.runId, ...confirming({ leftOut, since }), ...marks];
    const receipt = checkSeal(args);
    return [receipt.problems, receipt.missing, receipt.marked, receipt.daily !== undefined];
  };
  assert.deepEqual(check([]), [["marks_unconfirmed"], 0, 0, false]);
  // The number Rails says, and the load before had.
  assert.deepEqual(check(confirming({ marked })), [["marks_unconfirmed"], 0, 0, false]);
  assert.deepEqual(check([...confirming({ marked }), "--trial"]), [
    ["marks_unconfirmed"],
    0,
    0,
    false,
  ]);
  assert.deepEqual(check(confirming({ marked: 0 })), [[], 0, 0, true]);
});

void test("sealed: whom the last completed load had, or one that never finished since, is told apart from those long gone", async () => {
  const withOneMore = async (railsUserId: number) =>
    planLegacyIdentityLoad(
      parseLegacyIdentityExport(
        `${JSON.stringify({ railsUserId, email: `more-${railsUserId}@example.invalid`, hasLiveRailsSubscription: false })}\n${exportLines()}`,
      ),
      await legacyIdentityKey(keys),
      SUPPRESSION_KEY,
    );
  const load = await completedLoad(await withOneMore(7951));
  const settled = await facing(load.seq);
  await sleep(1100);
  // Somebody no load had before, and it stops after that first row.
  const extra = await withOneMore(7950);
  const between = extra.rows.filter((row) => String(row.railsUserId) === "7950");
  assert.equal(between.length, 1);
  const startedAt = Date.now();
  const digest = exportFileSha256(`seal-${++sealLoads}`);
  await assert.rejects(
    applyLegacyIdentityLoad(
      crashingAfter(1),
      { ...extra, rows: [...between, ...extra.rows] },
      {
        inputSha256: digest,
        startedAt,
        exportCapturedAt: Date.now(),
        batchSize: 1,
      },
    ),
    /writer_failed/,
  );
  abandonViaCli(legacyIdentityRunId(digest, startedAt));
  const last = await completedLoad(await plan());
  const facts = await facing(last.seq);
  // The unfinished load isn't "the load before": the completed one's person counts too.
  assert.deepEqual([facts.leftOut, facts.since], [settled.leftOut + 2, 2]);
  const receipt = checkSeal(["--check-seal", last.runId, ...confirming(facts)]);
  assert.deepEqual([receipt.problems, receipt.leftOutSinceLastLoad], [[], 2]);
  await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId IN (7950, 7951)");
});

void test("sealed: a deletion takes the person out and is no alarm; rows lost any other way are", async () => {
  await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  const load = await completedLoad(await plan());
  const facts = await facing(load.seq);
  const { leftOut } = facts;
  assert.ok(leftOut > 0);
  assert.deepEqual(checkSeal(["--check-seal", load.runId]).problems, [
    "marks_unconfirmed",
    "people_left_out",
  ]);
  const known = confirming(facts);
  const sealed = checkSeal(["--check-seal", load.runId, ...known]);
  const [taken] = z
    .array(z.object({ at: z.string() }))
    .parse(
      (
        await db.query(
          "SELECT CAST(exportCapturedAt AS CHAR) AS at FROM egghead_LegacyIdentityIndexRun WHERE runId = ?",
          [load.runId],
        )
      )[0],
    );
  assert.deepEqual(sealed, {
    ok: true,
    exportTakenAt: new Date(Number(taken?.at)).toISOString(),
    leftOut,
    deletedPeople: 0,
    deletedRows: 0,
    leftOutSinceLastLoad: 0,
    problems: [],
    warnings: [],
    rows: EXPECTED_COUNTS.indexRows,
    missing: 0,
    marked: EXPECTED_COUNTS.liveSubscriptionRows,
    erasures: 0,
    setting: `${LEGACY_INDEX_SEAL_ENV}=${load.runId}`,
    daily: `--check-seal ${load.runId} --expect-rows ${EXPECTED_COUNTS.indexRows} --expect-marked ${EXPECTED_COUNTS.liveSubscriptionRows} --expect-erasures 0 --expect-left-out ${leftOut}`,
  });
  const daily = () => checkSeal(sealed.daily?.split(" ") ?? []);
  assert.equal(daily().ok, true);
  try {
    // One row lost on its own, with nobody deleted.
    const lost = (await indexRows()).filter(
      (row) => row.railsUserId === String(RAILS_IDS.relinked),
    );
    await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = ?", [
      RAILS_IDS.relinked,
    ]);
    const alarm = daily();
    assert.deepEqual([alarm.ok, alarm.problems, alarm.missing], [false, ["rows_missing"], 1]);
    assert.equal(alarm.setting, undefined);
    // On the day of the seal, the operator can say that this many are missing.
    const missing = (count: number) =>
      checkSeal(["--check-seal", load.runId, ...known, ...confirming({ missing: count })]).problems;
    assert.deepEqual([missing(1), missing(2)], [[], ["rows_missing"]]);
    await db.query("INSERT INTO egghead_LegacyIdentityIndex VALUES ?", [
      lost.map((row) => [
        row.emailHmac,
        row.railsUserId,
        row.hasLiveRailsSubscription,
        row.refreshedAt,
        row.sourceRunId,
        row.sourceRunSeq,
      ]),
    ]);
    assert.equal(daily().ok, true);

    await erase(RAILS_IDS.linkable, PEOPLE.linkable);
    const deleted = daily();
    assert.deepEqual([deleted.ok, deleted.missing, deleted.erasures], [true, 1, 1]);
    // Gone from the table, and the seal holds for everybody else.
    assert.deepEqual(
      await sealedRoutes(load.runId, 400),
      HEALTHY.map(([email, expected]) =>
        email === PEOPLE.linkable ? { kind: "cb_new" } : expected,
      ),
    );

    // Emptied: every old member would be new. A sale can't tell, this check can.
    await db.query("DELETE FROM egghead_LegacyIdentityIndex");
    assert.deepEqual(daily().problems, ["rows_missing"]);
    const empty = confirming({ missing: EXPECTED_COUNTS.indexRows, marked: 0 });
    assert.deepEqual(checkSeal(["--check-seal", load.runId, ...empty]).problems, ["rows_missing"]);
    // So are the deletion marks, which a restore of an old copy would lose.
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
    const marks = checkSeal([
      "--check-seal",
      load.runId,
      "--expect-rows",
      "0",
      "--expect-marked",
      "0",
      "--expect-erasures",
      "1",
      "--expect-left-out",
      "0",
    ]);
    assert.deepEqual(marks.problems, ["rows_missing", "erasures_missing"]);
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  }
});

void test("sealed: a restored copy brings deleted people back, and only they are taken out again", async () => {
  await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  const older = await completedLoad(await plan({ emailChanged: true }));
  const load = await completedLoad(await plan());
  const known = confirming(await facing(load.seq));
  const day = checkSeal(["--check-seal", load.runId, ...known]).daily?.split(" ") ?? [];
  const copy = await indexRows();
  try {
    // Two people are deleted after the copy was made. One has a row from an older load too.
    await erase(RAILS_IDS.linkable, PEOPLE.linkable);
    await erase(RAILS_IDS.relinked, PEOPLE.relinked);
    const remaining = await indexRows();
    assert.deepEqual([checkSeal(day).problems, checkSeal(day).deletedRows], [[], 0]);
    const gone = copy.length - remaining.length;
    assert.ok(gone > 2);
    assert.ok(copy.some((row) => Number(row.sourceRunSeq) === older.seq));

    await db.query("DELETE FROM egghead_LegacyIdentityIndex");
    await db.query("INSERT INTO egghead_LegacyIdentityIndex VALUES ?", [
      copy.map((row) => [
        row.emailHmac,
        row.railsUserId,
        row.hasLiveRailsSubscription,
        row.refreshedAt,
        row.sourceRunId,
        row.sourceRunSeq,
      ]),
    ]);
    const back = checkSeal(day);
    assert.deepEqual(
      [back.problems, back.deletedPeople, back.deletedRows],
      [["deleted_people_back"], 2, gone],
    );

    const remove = (count: number) => {
      const run = runLoader(
        ["--delete-deleted-rows", String(count), "--confirm-target", target],
        loaderEnv,
      );
      logs.push(run.stdout, run.stderr);
      return run;
    };
    // Any other number is another plan. So is a row that came between the look and the lock.
    for (const wrong of [gone - 1, gone + 1])
      assert.match(remove(wrong).stderr, /deleted_rows_changed/);
    await assert.rejects(
      legacyIdentityIndexWriter(db).deleteRowsOf(
        [parseRailsUserId(RAILS_IDS.linkable)],
        gone,
        KEY_FINGERPRINT,
      ),
      /index_deleted_rows_changed/,
    );
    // Nobody can say whose a mark of another key is, so it doesn't go on without them.
    await db.query(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
      ["5".repeat(64), "6".repeat(64)],
    );
    assert.match(remove(gone).stderr, /index_marker_key_mismatch/);
    assert.deepEqual(await indexRows(), copy);
    await db.query("DELETE FROM egghead_LegacyIdentityErasure WHERE keyFingerprint = ?", [
      "6".repeat(64),
    ]);
    const removed = remove(gone);
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(JSON.parse(removed.stdout), {
      mode: "delete-deleted-rows",
      people: 2,
      deleted: gone,
    });
    assert.deepEqual(await indexRows(), remaining);
    assert.equal(checkSeal(day).ok, true);
    assert.match(remove(gone).stderr, /deleted_rows_changed/);
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  }
});

void test("deleted people are found page by page, in the order of their numbers", async () => {
  const load = await completedLoad(await plan());
  const key = await legacyIdentityKey(keys);
  // As text these stand in another order, and pages would skip some of them.
  const ids = ["9", "10", "100"];
  const marks = await Promise.all(ids.map((id) => legacyRailsIdMarker(id, key)));
  await db.query("DELETE FROM egghead_LegacyIdentityErasure");
  await db.query("INSERT INTO egghead_LegacyIdentityIndex VALUES ?", [
    ids.map((id, index) => [`${index}`.repeat(64), id, 0, 1, load.runId, load.seq]),
  ]);
  await db.query(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES ?",
    [marks.map((mark) => [mark, KEY_FINGERPRINT])],
  );
  try {
    const found = await deletedPeople(db, key, 1);
    assert.deepEqual([found.railsUserIds.map(String), found.rows], [ids, 3]);
    assert.deepEqual(await deletedPeople(db, key, 2), found);
    assert.deepEqual(await deletedPeople(db, key), found);
  } finally {
    await db.query("DELETE FROM egghead_LegacyIdentityErasure");
    await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId IN (?)", [ids]);
  }
});

void test("the delete after a restore waits for whoever has the lock", async () => {
  const load = await completedLoad(await plan());
  const person = "9201";
  await db.query("INSERT INTO egghead_LegacyIdentityIndex VALUES ?", [
    [["7".repeat(64), person, 0, 1, load.runId, load.seq]],
  ]);
  const holder = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  const rowsOf = async () => (await indexRows()).filter((row) => row.railsUserId === person).length;
  const other = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  try {
    await holder.beginTransaction();
    await holder.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE");
    let settled = false;
    const deletion = legacyIdentityIndexWriter(other)
      .deleteRowsOf([parseRailsUserId(person)], 1, KEY_FINGERPRINT)
      .finally(() => {
        settled = true;
      });
    await Promise.race([deletion.catch(() => undefined), sleep(750)]);
    assert.deepEqual([settled, await rowsOf()], [false, 1]);
    await holder.commit();
    assert.equal(await deletion, 1);
    assert.equal(await rowsOf(), 0);
  } finally {
    await holder.end();
    await other.end();
    await db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = ?", [person]);
  }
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
