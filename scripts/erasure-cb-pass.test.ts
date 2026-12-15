// Native MySQL 8 fixture, Unix socket only. Never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { after, before, mock, test } from "node:test";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sequence } from "./erasure-cb-sequence";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { discover } from "./erasure-cb-reads";
import { isSuppressionRead } from "./erasure-writer-schema-guard";
import {
  buildPlan as rawBuildPlan,
  mergePlans,
  keyed,
  publicReceipt,
  sha,
  type StripeEvidence,
  type RailsFacts,
  type Snapshot,
  type Column,
} from "./erasure-cb-model";
import { assertApplicable, openPlan, sealPlan } from "./erasure-cb-pass";
import {
  identifier,
  inventory,
  mutate,
  verifyChange,
  queryRows,
  type Db,
} from "./erasure-cb-store";

async function snapshot(db: Db, columns: Column[]): Promise<Snapshot> {
  const rows: Snapshot = {};
  await Promise.all(
    [...new Set(columns.map((column) => column.table))].map(async (table) => {
      rows[table] = await queryRows(db, `SELECT * FROM ${identifier(table)}`);
    }),
  );
  return rows;
}
const key = "synthetic-native-fixture-key-not-a-credential";
const asOf = Date.parse("2026-12-02T12:00:00Z");
const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
const fixtureUrl = new URL(process.env["ERASURE_MYSQL_FIXTURE_URL"] ?? "mysql://root@localhost/");
if (
  (!socketPath && !process.env["ERASURE_MYSQL_FIXTURE_URL"]) ||
  (socketPath && (!socketPath.startsWith("/") || socketPath.includes(":"))) ||
  !["localhost", "127.0.0.1"].includes(fixtureUrl.hostname)
)
  throw new Error("explicit local fixture required");
let db: Db;
const database = `erasure_fixture_${randomUUID().replaceAll("-", "")}`;
let stripe: StripeEvidence;
const fixtureRails = new Map<string, RailsFacts>();
const buildPlan = (
  input: Omit<Parameters<typeof rawBuildPlan>[0], "rails"> & { rails?: Map<string, RailsFacts> },
) => rawBuildPlan({ ...input, rails: input.rails ?? fixtureRails });
let columns: Awaited<ReturnType<typeof inventory>>;
const capture = async () =>
  buildPlan({ snapshot: await snapshot(db, columns), columns, key, asOf, stripe });
const insert = (table: string, values: Record<string, string | null>) =>
  db.execute(
    `INSERT INTO ${identifier(`egghead_${table}`)} (${Object.keys(values).map(identifier).join(",")}) VALUES (${Object.keys(
      values,
    )
      .map(() => "?")
      .join(",")})`,
    Object.values(values),
  );

before(async () => {
  db = await mysql.createConnection({
    ...(socketPath
      ? { socketPath }
      : { host: fixtureUrl.hostname, port: Number(fixtureUrl.port || 3306) }),
    user: decodeURIComponent(fixtureUrl.username),
    password: decodeURIComponent(fixtureUrl.password),
    dateStrings: true,
    jsonStrings: true,
    timezone: "Z",
  });
  await db.query(
    `CREATE DATABASE ${identifier(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
  );
  await db.query(`USE ${identifier(database)}`);
  const ddl = await readFile(
    new URL("../apps/builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
    "utf8",
  );
  await sequence(fixtureStatements(ddl), async (sql) => {
    await db.query(sql);
  });
  stripe = new Map();
  await sequence(["erase", "returned", "paid", "recent", "unknown"], async (id) => {
    const email = `${id}@example.invalid`;
    const hmac = await suppressionHmac(email, key);
    await insert("User", {
      id,
      email,
      name: "Synthetic fixture",
      createdAt: id === "returned" ? "2026-12-02 01:00:00" : "2024-01-01 00:00:00",
    });
    await insert("ErasureSuppression", {
      hmac,
      source: "fixture",
      createdAt: "2026-12-01 00:00:00",
    });
    stripe.set(id, { live: id === "paid" ? 1 : 0, latest: 0 });
    fixtureRails.set(hmac, {
      erasureAt: id === "unknown" ? null : "2026-12-01T00:00:00.000Z",
      userCreatedAt: "2024-01-01T00:00:00.000Z",
      lastSignInAt: null,
      customerIds: [],
      subscriptions: [],
      purchases: [],
      coverage: "complete",
    });
  });
  await insert("User", {
    id: "unrelated",
    email: "other@example.invalid",
    createdAt: "2024-01-01 00:00:00",
  });
  await insert("Purchase", {
    id: "old-money",
    userId: "erase",
    productId: "product-fixture",
    totalAmount: "123.45",
    createdAt: "2024-02-01 00:00:00",
    city: "Synthetic City",
    state: "CA",
    country: "US",
    ip_address: "192.0.2.1",
    fields: '{"email":"erase@example.invalid"}',
  });
  await insert("Purchase", {
    id: "recent-money",
    userId: "recent",
    productId: "product-fixture",
    totalAmount: "80",
    createdAt: "2026-11-01 00:00:00",
  });
  await insert("Profile", {
    id: "profile-erase",
    userId: "erase",
    type: "default",
    fields: '{"name":"Synthetic fixture"}',
  });
  await insert("LessonProgress", {
    id: "progress-erase",
    userId: "erase",
    lessonId: "fixture-lesson",
    createdAt: "2024-01-01 00:00:00",
    updatedAt: "2024-01-01 00:00:00",
  });
  await insert("VerificationToken", {
    identifier: " ERASE@EXAMPLE.INVALID ",
    token: "own-token",
    createdAt: "2024-01-01 00:00:00",
    expires: "2024-01-02 00:00:00",
  });
  await insert("VerificationToken", {
    identifier: "érase@example.invalid",
    token: "other-token",
    expires: "2027-01-01 00:00:00",
  });
  columns = await inventory(db);
});
void test("suppression ledger text columns are inventoried, contain no email-shaped data and stay outside broad payload discovery", async () => {
  const textColumns = columns
    .filter(
      (column) =>
        column.table === "egghead_ErasureSuppression" &&
        /char|text|json|enum/.test(column.dataType),
    )
    .map((column) => column.column)
    .toSorted();
  assert.deepEqual(textColumns, [
    "hmac",
    "liftedSource",
    "selfSignInNonce",
    "selfSignInTokenHash",
    "source",
  ]);
  const ledger = await queryRows(db, "SELECT * FROM egghead_ErasureSuppression");
  assert.ok(ledger.length > 0);
  for (const row of ledger) {
    for (const column of textColumns) {
      const value = row[column];
      if (typeof value === "string") assert.doesNotMatch(value, /[^\s@]+@[^\s@]+\.[^\s@]+/u);
    }
  }
  const query = mock.method(db, "query");
  try {
    const discovery = await discover(db, columns, key);
    assert.equal(discovery.tombstones.length, ledger.length);
    assert.ok(discovery.hits.every((hit) => hit.table !== "egghead_ErasureSuppression"));
    const ledgerQueries = query.mock.calls
      .map((call) => {
        const options = call.arguments[0];
        return typeof options === "string" ? options : options.sql;
      })
      .filter(isSuppressionRead);
    const payloadPrefix = "SELECT `hmac`,`createdAt`,`liftedAt` FROM";
    const windowPrefix = "SELECT `hmac` FROM";
    assert.ok(ledgerQueries.some((sql) => sql.startsWith(payloadPrefix)));
    assert.ok(ledgerQueries.some((sql) => sql.startsWith(windowPrefix)));
    for (const sql of ledgerQueries) {
      assert.ok(sql.startsWith(payloadPrefix) || sql.startsWith(windowPrefix));
      assert.ok(sql.includes("FORCE INDEX (`PRIMARY`)"));
      assert.ok(sql.includes("LIMIT 250"));
      if (sql.startsWith(payloadPrefix)) {
        assert.ok(sql.includes("`hmac` IN ("));
        assert.ok(sql.includes("liftedAt IS NULL"));
      }
      for (const column of textColumns.filter((name) => name !== "hmac"))
        assert.ok(!sql.includes(identifier(column)));
    }
    console.log(
      "PASS suppression ledger: five text columns inventoried; no email-shaped data; tombstone-only reads, no broad payload scan",
    );
  } finally {
    query.mock.restore();
  }
});

after(async () => {
  if (db) {
    await db.query(`DROP DATABASE ${identifier(database)}`);
    await db.end();
  }
});

void test("all four groups, recent purchase hold, aggregate-only receipt and encrypted exact plan", async () => {
  const plan = await capture();
  assert.deepEqual(
    plan.candidates
      .map((c) => [c.id, c.group])
      .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    [
      ["erase", "delete"],
      ["paid", "paid"],
      ["recent", "paid"],
      ["returned", "returned"],
      ["unknown", "erasure-time-unknown"],
    ],
  );
  const receipt = publicReceipt({
    plan,
    key,
    source: "fixture-source",
    schema: sha(columns),
    asOf,
  });
  assert.deepEqual(receipt.groups, {
    returned: 1,
    paid: 2,
    delete: 1,
    "erasure-time-unknown": 1,
    "held: unresolved coverage": 0,
    "charged after erasure": 0,
  });
  assert.equal(receipt.tables["egghead_Purchase"]?.anonymize, 1);
  assert.equal(receipt.tables["egghead_VerificationToken"]?.delete, 1);
  assert.equal(receipt.liveSubscriptions, 1);
  assert.ok(
    receipt.targets.some(
      (target) =>
        target.liveSubscriptions === 1 &&
        target.prefix ===
          plan.candidates.find((candidate) => candidate.id === "paid")?.hmac.slice(0, 16),
    ),
  );
  assert.equal(receipt.expectedDeleteCount, 1);
  assert.equal(JSON.stringify(receipt).includes("@example"), false);
  assert.equal(JSON.stringify(receipt).includes("old-money"), false);
  const exact = plan.candidates.map(({ id, hmac, group }) => ({ id, hmac, group }));
  const encrypted = sealPlan(exact, key);
  assert.equal(encrypted.includes("erase"), false);
  assert.deepEqual(openPlan(encrypted, key), exact);
  assert.throws(() => openPlan(encrypted, "wrong-key"));
  assertApplicable({ receipt, pinned: receipt, actualSha: "same", expectedSha: "same" });
  assert.throws(() =>
    assertApplicable({ receipt, pinned: receipt, actualSha: "same", expectedSha: "different" }),
  );
  assert.throws(() =>
    assertApplicable({
      receipt: { ...receipt, commitment: "changed" },
      pinned: receipt,
      actualSha: "same",
      expectedSha: "same",
    }),
  );
  assert.throws(() =>
    assertApplicable({
      receipt: { ...receipt, groups: { ...receipt.groups, delete: 2 } },
      pinned: receipt,
      actualSha: "same",
      expectedSha: "same",
    }),
  );
  assert.throws(() =>
    assertApplicable({
      receipt: { ...receipt, blockers: ["unknown"] },
      pinned: receipt,
      actualSha: "same",
      expectedSha: "same",
    }),
  );
  const path = process.env["ERASURE_FIXTURE_RECEIPT"];
  if (path)
    await writeFile(
      path,
      `${JSON.stringify({ ...receipt, proof: "native MySQL fixture only; NOT a production dry run" }, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    );
});

void test("changing only tombstone load dates cannot influence any of the four groups", async () => {
  const original = (await capture()).candidates.map((candidate) => [candidate.id, candidate.group]);
  assert.equal(new Set(original.map(([, group]) => group)).size, 4);
  await db.beginTransaction();
  try {
    await sequence(["2000-01-01 00:00:00", "2030-01-01 00:00:00"], async (timestamp) => {
      await db.execute("UPDATE egghead_ErasureSuppression SET createdAt = ? WHERE source = ?", [
        timestamp,
        "fixture",
      ]);
      assert.equal(
        (
          await queryRows(
            db,
            "SELECT COUNT(*) n FROM egghead_ErasureSuppression WHERE createdAt = ? AND source = ?",
            [timestamp, "fixture"],
          )
        )[0]?.["n"],
        original.length,
      );
      assert.deepEqual(
        (await capture()).candidates.map((candidate) => [candidate.id, candidate.group]),
        original,
      );
    });
  } finally {
    await db.rollback();
  }
});
void test("unknown email-bearing table blocks apply", async () => {
  await db.query(
    "CREATE TABLE egghead_Unexpected (id varchar(32) PRIMARY KEY, email varchar(255))",
  );
  try {
    const allColumns = await inventory(db);
    const plan = await buildPlan({
      snapshot: await snapshot(db, allColumns),
      columns: allColumns,
      key,
      asOf,
      stripe,
    });
    assert.ok(
      plan.candidates.every((candidate) =>
        candidate.blockers.some((b) => b.includes("egghead_Unexpected.email")),
      ),
    );
  } finally {
    await db.query("DROP TABLE egghead_Unexpected");
  }
});

const indexBlockers = (plan: { blockers: string[] }) =>
  plan.blockers.filter((b) => /LegacyIdentity|LEGACY_INDEX/.test(b));
void test("legacy identity index migration: the index is mapped; an unmapped identity column on a new table still refuses", async () => {
  // The reviewed migration file itself, not a hand-copied shape.
  const statements = (
    await readFile(
      new URL("../apps/web/src/signup/migrations/0001-legacy-identity-index.sql", import.meta.url),
      "utf8",
    )
  )
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  assert.equal(statements.length, 4);
  await sequence(statements, async (statement) => {
    await db.query(statement);
  });
  try {
    const allColumns = await inventory(db);
    const mapped = await buildPlan({
      snapshot: await snapshot(db, allColumns),
      columns: allColumns,
      key,
      asOf,
      stripe,
      legacyIndex: { kind: "unkeyed" },
    });
    // Mapped: the index's emailHmac and railsUserId, its run and its lock table add no blocker.
    assert.deepEqual(indexBlockers(mapped), []);
    assert.ok(
      publicReceipt({ plan: mapped, key, source: "fixture-source", schema: sha(allColumns), asOf })
        .groups.delete >= 1,
    );
    // The table exists but the pass was given no custody decision: every candidate holds.
    const undecided = await buildPlan({
      snapshot: await snapshot(db, allColumns),
      columns: allColumns,
      key,
      asOf,
      stripe,
    });
    assert.deepEqual(indexBlockers(undecided), ["LEGACY_INDEX_ACCESS_UNRESOLVED"]);
    const undecidedReceipt = publicReceipt({
      plan: undecided,
      key,
      source: "fixture-source",
      schema: sha(allColumns),
      asOf,
    });
    assert.equal(undecidedReceipt.groups.delete, 0);
    assert.throws(
      () =>
        assertApplicable({
          receipt: undecidedReceipt,
          pinned: undecidedReceipt,
          actualSha: "same",
          expectedSha: "same",
        }),
      /NOTHING_DELETABLE/,
    );
    // Rows present with no key to select them: held, never skipped.
    const withRows = await snapshot(db, allColumns);
    withRows["egghead_LegacyIdentityIndex"] = [
      { emailHmac: "a".repeat(64), railsUserId: "1", sourceRunSeq: "1" },
    ];
    assert.deepEqual(
      indexBlockers(
        await buildPlan({
          snapshot: withRows,
          columns: allColumns,
          key,
          asOf,
          stripe,
          legacyIndex: { kind: "unkeyed" },
        }),
      ),
      ["LEGACY_INDEX_KEY_MISSING"],
    );
    // The mapping is the index table's own: the same columns on a new table refuse.
    await db.query(
      "CREATE TABLE egghead_LegacyIdentityShadow (id VARCHAR(64) NOT NULL, emailHmac CHAR(64) NOT NULL, railsUserId BIGINT UNSIGNED NOT NULL, PRIMARY KEY (id))",
    );
    const shadowColumns = await inventory(db);
    const shadow = await buildPlan({
      snapshot: await snapshot(db, shadowColumns),
      columns: shadowColumns,
      key,
      asOf,
      stripe,
      legacyIndex: { kind: "unkeyed" },
    });
    assert.deepEqual(indexBlockers(shadow).toSorted(), [
      "unmapped identity column: egghead_LegacyIdentityShadow.emailHmac",
      "unmapped identity column: egghead_LegacyIdentityShadow.railsUserId",
    ]);
    // Nor are they mapped by name on an existing policy table.
    await db.query("ALTER TABLE egghead_Session ADD COLUMN emailHmac CHAR(64) NULL");
    try {
      const sessionColumns = await inventory(db);
      const session = await buildPlan({
        snapshot: await snapshot(db, sessionColumns),
        columns: sessionColumns,
        key,
        asOf,
        stripe,
        legacyIndex: { kind: "unkeyed" },
      });
      assert.ok(session.blockers.includes("unmapped identity column: egghead_Session.emailHmac"));
    } finally {
      await db.query("ALTER TABLE egghead_Session DROP COLUMN emailHmac");
    }
    const receipt = publicReceipt({
      plan: shadow,
      key,
      source: "fixture-source",
      schema: sha(shadowColumns),
      asOf,
    });
    // Global blockers reach every candidate: the fixture's one deletable person is held.
    assert.equal(receipt.groups.delete, 0);
    assert.ok(receipt.groups["held: unresolved coverage"] >= 1);
    assert.throws(
      () => assertApplicable({ receipt, pinned: receipt, actualSha: "same", expectedSha: "same" }),
      /NOTHING_DELETABLE/,
    );
    // Even a receipt claiming a deletable person is refused on the coverage gate.
    const claimed = {
      ...receipt,
      groups: { ...receipt.groups, delete: 1 },
      expectedDeleteCount: 1,
    };
    assert.throws(
      () =>
        assertApplicable({
          receipt: claimed,
          pinned: claimed,
          actualSha: "same",
          expectedSha: "same",
        }),
      /COVERAGE_UNRESOLVED/,
    );
  } finally {
    await db.query("DROP TABLE IF EXISTS egghead_LegacyIdentityShadow");
    await db.query("DROP TABLE egghead_LegacyIdentityIndex");
    await db.query("DROP TABLE egghead_LegacyIdentityIndexRun");
    await db.query("DROP TABLE egghead_LegacyIdentityIndexLock");
  }
});
void test("session without creation date preserves rather than guessing", async () => {
  await insert("Session", {
    userId: "erase",
    sessionToken: "synthetic-session",
    expires: "2027-01-01 00:00:00",
  });
  try {
    assert.equal((await capture()).candidates.find((c) => c.id === "erase")?.group, "returned");
  } finally {
    await db.execute("DELETE FROM egghead_Session WHERE sessionToken = ?", ["synthetic-session"]);
  }
});

void test("missing Stripe evidence cannot be treated as no subscription", async () => {
  const evidence = new Map(stripe);
  evidence.delete("erase");
  const plan = await buildPlan({
    snapshot: await snapshot(db, columns),
    columns,
    key,
    asOf,
    stripe: evidence,
  });
  assert.ok(
    plan.candidates.find((c) => c.id === "erase")?.blockers.includes("Stripe evidence missing"),
  );
});

void test("post-tombstone progress preserves account even with pre-erasure user creation", async () => {
  await db.execute("UPDATE egghead_LessonProgress SET updatedAt = ? WHERE id = ?", [
    "2026-12-02 00:00:00",
    "progress-erase",
  ]);
  try {
    assert.equal((await capture()).candidates.find((c) => c.id === "erase")?.group, "returned");
  } finally {
    await db.execute("UPDATE egghead_LessonProgress SET updatedAt = ? WHERE id = ?", [
      "2024-01-01 00:00:00",
      "progress-erase",
    ]);
  }
});

void test("shared purchase ownership blocks apply", async () => {
  await insert("MerchantCustomer", {
    id: "shared-customer",
    userId: "erase",
    merchantAccountId: "fixture-account",
    identifier: "cus_synthetic",
    createdAt: "2024-01-01 00:00:00",
  });
  await insert("MerchantCharge", {
    id: "shared-charge",
    userId: "returned",
    merchantAccountId: "fixture-account",
    merchantProductId: "fixture-product",
    merchantCustomerId: "shared-customer",
    identifier: "ch_synthetic",
    createdAt: "2024-01-01 00:00:00",
  });
  try {
    const plan = await capture();
    assert.ok(
      plan.candidates
        .find((candidate) => candidate.id === "erase")
        ?.blockers.some((blocker) => blocker.includes("shared money")),
    );
    assert.equal(
      plan.candidates.find((candidate) => candidate.id === "erase")?.group,
      "held: unresolved coverage",
    );
    const current = await snapshot(db, columns),
      discovery = await discover(db, columns, key);
    const pieces = await Promise.all(
      [...discovery.matches].map(([id, match]) =>
        buildPlan({
          snapshot: current,
          columns,
          key,
          asOf,
          stripe,
          rails: fixtureRails,
          matches: new Map([[id, match]]),
        }),
      ),
    );
    assert.equal(
      mergePlans(pieces).candidates.find((candidate) => candidate.id === "erase")?.group,
      "held: unresolved coverage",
    );
  } finally {
    await db.execute("DELETE FROM egghead_MerchantCharge WHERE id = ?", ["shared-charge"]);
    await db.execute("DELETE FROM egghead_MerchantCustomer WHERE id = ?", ["shared-customer"]);
  }
});

void test("one-user transaction rolls back on affected-row mismatch", async () => {
  const candidate = (await capture()).candidates.find((c) => c.id === "erase");
  assert.ok(candidate);
  await db.beginTransaction();
  try {
    await sequence(candidate.changes, (change) => mutate(db, change));
    await assert.rejects(
      mutate(db, { table: "egghead_User", key: { id: "absent-fixture" }, before: {}, set: null }),
      /affected row/,
    );
  } finally {
    await db.rollback();
  }
  assert.ok((await capture()).candidates.some((c) => c.id === "erase"));
  assert.equal(
    (await queryRows(db, "SELECT userId FROM egghead_Purchase WHERE id = ?", ["old-money"]))[0]?.[
      "userId"
    ],
    "erase",
  );
});

void test("native unmapped identity payload blocks both row scanning and discovery-hit planning", async () => {
  await db.query("CREATE TABLE egghead_OpaqueArchive (id varchar(32) PRIMARY KEY,payload JSON)");
  await db.execute("INSERT INTO egghead_OpaqueArchive (id,payload) VALUES (?,?)", [
    "archive",
    JSON.stringify({ email: "erase@example.invalid" }),
  ]);
  try {
    const metadata = await inventory(db),
      current = await snapshot(db, metadata),
      discovery = await discover(db, metadata, key);
    await sequence([false, true], async (includeHits) => {
      const plan = await buildPlan({
        snapshot: current,
        columns: metadata,
        key,
        asOf,
        stripe,
        rails: fixtureRails,
        ...(includeHits ? { payloadMatches: discovery.hits } : {}),
      });
      assert.ok(
        plan.candidates
          .find((candidate) => candidate.id === "erase")
          ?.blockers.includes("unmapped identity payload: egghead_OpaqueArchive"),
      );
    });
  } finally {
    await db.query("DROP TABLE egghead_OpaqueArchive");
  }
});
void test("other prefixes are ignored while unknown financial metadata still refuses apply", async () => {
  await db.query(
    "CREATE TABLE ExternalIdentityCopy (id varchar(32) PRIMARY KEY, email varchar(255))",
  );
  try {
    const discovered = await inventory(db);
    const plan = await buildPlan({
      snapshot: await snapshot(db, discovered),
      columns: discovered,
      key,
      asOf,
      stripe,
    });
    assert.ok(
      plan.candidates.every(
        (candidate) =>
          !candidate.blockers.some((blocker) => blocker.includes("ExternalIdentityCopy")),
      ),
    );
  } finally {
    await db.query("DROP TABLE ExternalIdentityCopy");
  }
  await db.execute("UPDATE egghead_Purchase SET fields = ? WHERE id = ?", [
    '{"sellerCommission":42}',
    "old-money",
  ]);
  try {
    assert.ok(
      (await capture()).candidates
        .find((c) => c.id === "erase")
        ?.blockers.some((b) => b.includes("unreviewed financial metadata")),
    );
  } finally {
    await db.execute("UPDATE egghead_Purchase SET fields = ? WHERE id = ?", [
      '{"email":"erase@example.invalid"}',
      "old-money",
    ]);
  }
});

void test("another member invited by the target is anonymized, never deleted", async () => {
  await insert("OrganizationMembership", {
    id: "invited-member",
    userId: "unrelated",
    invitedById: "erase",
    organizationId: "shared-org",
    createdAt: "2024-01-01 00:00:00",
  });
  try {
    const candidate = (await capture()).candidates.find((c) => c.id === "erase");
    assert.ok(candidate);
    const change = candidate.changes.find((c) => c.table === "egghead_OrganizationMembership");
    assert.deepEqual(change?.set, { invitedById: "erased" });
    assert.deepEqual(change?.key, { id: "invited-member" });
  } finally {
    await db.execute("DELETE FROM egghead_OrganizationMembership WHERE id = ?", ["invited-member"]);
  }
});

void test("every table policy has native fixture rows; retention and review blockers are explicit", async () => {
  await db.beginTransaction();
  try {
    const fixtures: Record<string, Record<string, string | null>> = {
      Account: {
        userId: "erase",
        type: "oauth",
        provider: "fixture",
        providerAccountId: "account",
      },
      Session: { userId: "erase", sessionToken: "session", expires: "2030-01-01 00:00:00" },
      UserPrefs: { id: "prefs", userId: "erase" },
      UserRole: { userId: "erase", roleId: "role" },
      UserPermission: { userId: "erase", permissionId: "permission" },
      CommunicationPreference: {
        id: "preference",
        userId: "erase",
        channelId: "channel",
        preferenceTypeId: "type",
      },
      ContentContribution: {
        id: "contribution",
        userId: "erase",
        contentId: "content",
        contributionTypeId: "type",
      },
      ResourceProgress: { userId: "erase", resourceId: "resource" },
      DeviceAccessToken: { token: "device-token", userId: "erase" },
      DeviceVerification: {
        deviceCode: "device",
        userCode: "code",
        verifiedByUserId: "erase",
        expires: "2030-01-01 00:00:00",
      },
      PersonalAccessToken: {
        id: "personal-token",
        userId: "erase",
        name: "fixture",
        publicId: "public",
        tokenPrefix: "prefix",
        tokenHash: "hash",
        scopes: "[]",
      },
      LegacyFeedToken: {
        id: "feed",
        userId: "erase",
        legacyRailsUserId: "fixture-legacy",
        tokenSha256: "0".repeat(64),
      },
      Entitlement: {
        id: "entitlement",
        userId: "erase",
        entitlementType: "fixture",
        sourceType: "fixture",
        sourceId: "source",
      },
      QuestionResponse: {
        id: "response",
        userId: "erase",
        surveyId: "survey",
        questionId: "question",
      },
      Comment: { id: "comment", userId: "erase", text: "fixture" },
      Invite: {
        id: "invite",
        userId: "unrelated",
        invitedById: "erase",
        inviteEmail: "other@example.invalid",
      },
      PurchaseUserTransfer: {
        id: "transfer",
        purchaseId: "old-money",
        sourceUserId: "erase",
        targetUserId: "unrelated",
      },
      Organization: {
        id: "personal-org",
        personalOrganizationUserId: "erase",
        name: "fixture",
        fields: "{}",
      },
      OrganizationMembership: {
        id: "membership",
        userId: "erase",
        invitedById: "erase",
        organizationId: "personal-org",
        fields: "{}",
      },
      OrganizationMembershipRole: { organizationMembershipId: "membership", roleId: "role" },
      ContentResource: { id: "content", type: "post", createdById: "erase", fields: "{}" },
      ContentResourceVersion: {
        id: "version",
        resourceId: "content",
        versionNumber: "1",
        createdById: "erase",
        fields: "{}",
      },
      MerchantCustomer: {
        id: "customer",
        userId: "erase",
        merchantAccountId: "account",
        identifier: "cus_saved",
      },
      MerchantCharge: {
        id: "charge",
        userId: "erase",
        merchantAccountId: "account",
        merchantProductId: "product",
        merchantCustomerId: "customer",
        identifier: "ch_saved",
      },
      MerchantSubscription: {
        id: "merchant-sub",
        merchantAccountId: "account",
        merchantProductId: "product",
        merchantCustomerId: "customer",
        identifier: "sub_saved",
        label: "fixture",
      },
      Subscription: {
        id: "subscription",
        productId: "product",
        merchantSubscriptionId: "merchant-sub",
        organizationId: "personal-org",
        status: "canceled",
        fields: "{}",
      },
      MerchantSession: {
        organizationId: "personal-org",
        id: "checkout-session",
        merchantAccountId: "account",
        identifier: "cs_saved",
      },
      MerchantEvents: {
        id: "event",
        merchantAccountId: "account",
        identifier: "evt_saved",
        payload: '{"customer":"cus_saved","amount":42}',
      },
    };
    await sequence(Object.entries(fixtures), async ([table, values]) => {
      if (columns.some((c) => c.table === `egghead_${table}` && c.column === "createdAt"))
        values["createdAt"] = "2020-01-01 00:00:00";
      await insert(table, values);
    });
    await db.execute(
      "UPDATE egghead_Purchase SET merchantSessionId='checkout-session',merchantChargeId='charge',organizationId='personal-org',organizationMembershipId='membership' WHERE id='old-money'",
    );
    const candidate = (await capture()).candidates.find((c) => c.id === "erase");
    assert.ok(candidate);
    const touched = new Set(candidate.changes.map((c) => c.table));
    const expected = [
      "User",
      "Profile",
      "LessonProgress",
      "Purchase",
      "VerificationToken",
      ...Object.keys(fixtures),
    ];
    for (const table of expected) assert.ok(touched.has(`egghead_${table}`), table);
    assert.ok(candidate.blockers.some((s) => s.includes("authored content")));
    assert.ok(candidate.blockers.some((s) => s.includes("provider event")));
    assert.equal(
      candidate.blockers.some((s) => s.includes("OAUTH_ACCOUNT_CREATION_UNKNOWN")),
      true,
    );
    assert.equal(
      candidate.changes.find((c) => c.table === "egghead_MerchantCustomer")?.set?.["identifier"],
      undefined,
    );
    assert.equal(
      candidate.changes.find((c) => c.table === "egghead_MerchantSession")?.set?.["identifier"],
      undefined,
    );
    assert.deepEqual(candidate.changes.find((c) => c.table === "egghead_Invite")?.set, {
      invitedById: "erased",
    });
    assert.deepEqual(
      candidate.changes.find((c) => c.table === "egghead_PurchaseUserTransfer")?.set,
      { sourceUserId: "erased" },
    );
  } finally {
    await db.rollback();
  }
});

void test("live subscriptions always group 2; team memberships, new identity columns and look-alikes block", async () => {
  const hmac = await suppressionHmac("erase@example.invalid", key),
    evidence = new Map(stripe);
  evidence.set("erase", { live: 1, latest: asOf });
  assert.equal(
    (
      await buildPlan({
        snapshot: await snapshot(db, columns),
        columns,
        key,
        asOf,
        stripe: evidence,
      })
    ).candidates.find((c) => c.id === "erase")?.group,
    "paid",
  );
  await db.beginTransaction();
  try {
    await insert("Organization", { id: "team", name: "Team" });
    await insert("OrganizationMembership", {
      id: "team-member",
      userId: "erase",
      invitedById: "unrelated",
      organizationId: "team",
    });
    assert.ok(
      (await capture()).candidates
        .find((c) => c.id === "erase")
        ?.blockers.includes("NON_PERSONAL_ORGANIZATION"),
    );
    const plan = await buildPlan({
      snapshot: await snapshot(db, columns),
      columns,
      key,
      asOf,
      stripe,
      matches: new Map([["erase", { hmac, rawEmails: ["K@example.invalid"] }]]),
    });
    assert.ok(
      plan.candidates.find((c) => c.id === "erase")?.blockers.includes("NON_ASCII_IDENTITY"),
    );
  } finally {
    await db.rollback();
  }
  await db.query("ALTER TABLE egghead_Entitlement ADD COLUMN ownerId varchar(255)");
  try {
    const metadata = await inventory(db);
    assert.ok(
      (
        await buildPlan({
          snapshot: await snapshot(db, metadata),
          columns: metadata,
          key,
          asOf,
          stripe,
        })
      ).candidates.every((candidate) =>
        candidate.blockers.some((s) => s.includes("Entitlement.ownerId")),
      ),
    );
  } finally {
    await db.query("ALTER TABLE egghead_Entitlement DROP COLUMN ownerId");
  }
});

void test("native apply anonymizes money, preserves financial and protected records, repeat is a no-op", async () => {
  const initialPlan = await capture();
  const protectedBefore = initialPlan.candidates.filter((c) => c.group !== "delete");
  const candidate = initialPlan.candidates.find((c) => c.id === "erase");
  assert.ok(candidate);
  const changeFingerprint = keyed(protectedBefore, key);
  await db.beginTransaction();
  try {
    await sequence(candidate.changes, (change) => mutate(db, change));
    await sequence(candidate.changes, (change) => verifyChange(db, change));
    assert.equal(
      (await capture()).candidates.some((c) => c.id === "erase"),
      false,
    );
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  const finalPlan = await capture();
  assert.equal(keyed(finalPlan.candidates, key), changeFingerprint);
  const purchase = (
    await queryRows(db, "SELECT * FROM egghead_Purchase WHERE id = ?", ["old-money"])
  )[0];
  assert.ok(purchase);
  assert.equal(purchase["userId"], null);
  assert.equal(purchase["ip_address"], null);
  assert.equal(purchase["fields"], "{}");
  assert.equal(Number(purchase["totalAmount"]), 123.45);
  assert.equal(purchase["productId"], "product-fixture");
  assert.equal(purchase["city"], "Synthetic City");
  assert.equal(purchase["state"], "CA");
  assert.equal(purchase["country"], "US");
  assert.equal(
    (await queryRows(db, "SELECT COUNT(*) AS n FROM egghead_VerificationToken"))[0]?.["n"],
    1,
  );
  assert.equal((await capture()).candidates.filter((c) => c.group === "delete").length, 0);
});
