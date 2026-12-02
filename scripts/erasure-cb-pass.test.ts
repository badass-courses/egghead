// Native MySQL 8 fixture, Unix socket only. Never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sequence } from "./erasure-cb-sequence";
import { buildPlan, keyed, publicReceipt, sha, type StripeEvidence } from "./erasure-cb-model";
import { assertApplicable, openPlan, sealPlan } from "./erasure-cb-pass";
import {
  identifier,
  inventory,
  mutate,
  verifyChange,
  queryRows,
  snapshot,
  type Db,
} from "./erasure-cb-store";

const key = "synthetic-native-fixture-key-not-a-credential";
const asOf = Date.parse("2026-12-02T12:00:00Z");
const socketPath = process.env["ERASURE_MYSQL_FIXTURE_SOCKET"];
if (!socketPath || !socketPath.startsWith("/") || socketPath.includes(":"))
  throw new Error("explicit local Unix fixture socket required");
let db: Db;
const database = `erasure_fixture_${randomUUID().replaceAll("-", "")}`;
let stripe: StripeEvidence;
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
    socketPath,
    user: "root",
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
  const suppressionDdl = await readFile(
    new URL("sql/erasure-suppression.sql", import.meta.url),
    "utf8",
  );
  await sequence(
    `${ddl}\n${suppressionDdl}`
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean),
    async (sql) => {
      await db.query(sql);
    },
  );
  stripe = new Map();
  await sequence(["erase", "returned", "paid", "recent"], async (id) => {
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
    stripe.set(hmac, { live: id === "paid" ? 1 : 0, latest: 0 });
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
    expires: "2027-01-01 00:00:00",
  });
  await insert("VerificationToken", {
    identifier: "érase@example.invalid",
    token: "other-token",
    expires: "2027-01-01 00:00:00",
  });
  columns = await inventory(db);
});
after(async () => {
  if (db) {
    await db.query(`DROP DATABASE ${identifier(database)}`);
    await db.end();
  }
});

void test("all three groups, recent purchase hold, aggregate-only receipt and encrypted exact plan", async () => {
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
    ],
  );
  const receipt = publicReceipt({
    plan,
    key,
    source: "fixture-source",
    schema: sha(columns),
    asOf,
    expected: 4,
  });
  assert.deepEqual(receipt.groups, { returned: 1, paid: 2, delete: 1 });
  assert.equal(receipt.tables["egghead_Purchase"]?.anonymize, 1);
  assert.equal(receipt.tables["egghead_VerificationToken"]?.delete, 1);
  assert.equal(receipt.liveSubscriptions, 1);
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
    assert.ok(plan.blockers.some((b) => b.includes("egghead_Unexpected.email")));
  } finally {
    await db.query("DROP TABLE egghead_Unexpected");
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
  const hmac = await suppressionHmac("erase@example.invalid", key);
  const evidence = new Map(stripe);
  evidence.delete(hmac);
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
    userId: "unrelated",
    merchantAccountId: "fixture-account",
    merchantProductId: "fixture-product",
    merchantCustomerId: "shared-customer",
    identifier: "ch_synthetic",
    createdAt: "2024-01-01 00:00:00",
  });
  try {
    assert.ok(
      (await capture()).candidates
        .find((c) => c.id === "erase")
        ?.blockers.some((b) => b.includes("shared money")),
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

void test("non-prefixed identity tables and unknown financial metadata also refuse apply", async () => {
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
    assert.ok(plan.blockers.some((b) => b.includes("ExternalIdentityCopy.email")));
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
