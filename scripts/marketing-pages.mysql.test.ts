import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { sql } from "drizzle-orm";
import mysql from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { markerRow } from "../apps/web/src/marketing/marker";
import { saveMarketingOptOut } from "../apps/web/src/marketing/opt-out";
import { confirm, offerConfirmation, unsubscribe } from "../apps/web/src/marketing/page-choices";
import { mailPage } from "../apps/web/src/marketing/page-html";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_pages_test");
await setup.end();
const pool = mysql.createPool(new URL("/marketing_pages_test", url).href);
const db = drizzle(pool);
after(() => pool.end());
const key = "synthetic-marketing";
const blockKey = "synthetic-block";
const contact = "co_123456789abcd";
const user = "member";
const email = "member@example.invalid";
const old = { eventId: "earlier", source: "import", refusedAt: new Date(0) };
const rows = () =>
  db
    .select()
    .from(stops)
    .where(sql`kind <> 'key'`)
    .orderBy(stops.id);
await pool.query(
  readFileSync(
    new URL("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
    "utf8",
  ),
);
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, createdAt TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3))",
);
await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", [user, email]);
await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
  "another",
  "second@example.invalid",
]);
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY, liftedAt DATETIME)",
);
beforeEach(async () => {
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = blockKey;
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await db.insert(stops).values(markerRow(key));
});
function proofOf(result: { proof?: string }) {
  assert.ok(result.proof);
  assert.doesNotMatch(
    Buffer.from(result.proof.split(".")[0] ?? "", "base64url").toString(),
    /co_|member|@/,
  );
  return result.proof;
}

void test("a new contact gets one undo, a repeat visit gets support, and a repeated click succeeds", async () => {
  const first = await unsubscribe(db, contact, null);
  const proof = proofOf(first);
  assert.deepEqual(await unsubscribe(db, contact, null), { view: "saved", signedIn: false });
  assert.equal((await rows()).length, 1);
  assert.equal(await confirm(db, proof + "x", null), false);
  assert.equal(await confirm(db, proof, null, Date.now() + 600_001), false);
  assert.equal((await rows())[0]?.endedAt, null);
  assert.equal(await confirm(db, proof, null), true);
  const ended = await rows();
  assert.equal(ended[0]?.endReason, "click");
  assert.equal(await confirm(db, proof, null), true);
  assert.deepEqual(await rows(), ended);
  const next = proofOf(await unsubscribe(db, contact, null));
  assert.notEqual(next, proof);
  assert.equal(await confirm(db, proof, null), false);
  assert.equal((await rows()).filter((r) => !r.endedAt).length, 1);
});

void test("two connections opening one link save once and only one receives the proof", async () => {
  const results = await Promise.all([
    unsubscribe(db, contact, null),
    unsubscribe(db, contact, null),
  ]);
  assert.equal(results.filter((r) => r.proof).length, 1);
  assert.equal((await rows()).length, 1);
});

void test("a forwarded link saves two separate events, both bound to this visit", async () => {
  const first = await unsubscribe(db, contact, user);
  assert.equal(first.signedIn, true);
  const proof = proofOf(first);
  const before = await rows();
  assert.deepEqual(before.map((r) => r.kind).toSorted(), ["address", "contact", "user"]);
  assert.equal(new Set(before.map((r) => r.eventKey)).size, 2);
  assert.equal(await confirm(db, proof, null), false);
  assert.equal(await confirm(db, proof, "another"), false);
  assert.deepEqual(await rows(), before);
  assert.equal(await confirm(db, proof, user), true);
  assert.ok((await rows()).every((r) => r.endedAt));
});

async function expectUnsubscribedWithoutUndo(userId: string | null) {
  const choice = await unsubscribe(db, contact, userId);
  const html = await mailPage(choice).text();
  assert.ok(
    html.includes(
      "<h1>You’ve been unsubscribed from egghead’s newsletters, announcements and offers.</h1>",
    ),
  );
  assert.ok(
    html.includes(
      'If this was a mistake, please email <a href="mailto:support@egghead.io">support@egghead.io</a>.',
    ),
  );
  assert.equal(html.includes("That’s for the account you’re signed in with"), userId !== null);
  assert.doesNotMatch(html, /<button|name="proof"|get our emails again/);
  assert.deepEqual(choice, { view: "saved", signedIn: userId !== null });
}

void test("signed out with an older refusal sees the unsubscribe receipt without undo", async () => {
  await saveMarketingOptOut(db, { ...old, contactGuids: [contact] });
  const before = await rows();
  await expectUnsubscribedWithoutUndo(null);
  assert.deepEqual(await rows(), before);
});

void test("signed in with an older contact refusal sees both unsubscribed without undo", async () => {
  await saveMarketingOptOut(db, { ...old, contactGuids: [contact] });
  await expectUnsubscribedWithoutUndo(user);
  assert.deepEqual(
    (await rows())
      .filter((r) => !r.endedAt)
      .map((r) => r.kind)
      .toSorted(),
    ["address", "contact", "user"],
  );
  // A separate account confirmation cannot change the contact's earlier choice.
  assert.equal(await confirm(db, proofOf(await offerConfirmation(db, user)), user), true);
  assert.deepEqual(
    (await rows()).filter((r) => !r.endedAt).map((r) => r.kind),
    ["contact"],
  );
});

void test("a blocked address sees the unsubscribe receipt without undo", async () => {
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", [
    await suppressionHmac(email, blockKey),
  ]);
  await expectUnsubscribedWithoutUndo(user);
  assert.deepEqual(
    (await rows())
      .filter((r) => !r.endedAt)
      .map((r) => r.kind)
      .toSorted(),
    ["contact", "user"],
  );
  assert.deepEqual(await offerConfirmation(db, user), { view: "support" });
});

void test("an account can confirm its own earlier choice only after a click for that snapshot", async () => {
  await saveMarketingOptOut(db, { ...old, userId: user, email });
  const before = await rows();
  const proof = proofOf(await offerConfirmation(db, user));
  assert.deepEqual(await rows(), before);
  assert.equal(await confirm(db, proof, null), false);
  await saveMarketingOptOut(db, { ...old, eventId: "later", userId: user });
  assert.equal(await confirm(db, proof, user), false);
  assert.ok((await rows()).every((r) => !r.endedAt));
  assert.equal(await confirm(db, proofOf(await offerConfirmation(db, user)), user), true);
  assert.ok((await rows()).every((r) => r.endedAt));
});

void test("a new refusal on a second connection wins over the earlier undo", async () => {
  const proof = proofOf(await unsubscribe(db, contact, user));
  const writer = await pool.getConnection();
  try {
    await writer.beginTransaction();
    await writer.execute(
      "INSERT INTO egghead_MarketingOptOut(id,eventKey,kind,identifier,source,refusedAt) VALUES(UUID(),'other','contact',?,'other',NOW())",
      [contact],
    );
    const clicking = confirm(db, proof, user);
    await writer.commit();
    assert.equal(await clicking, false);
    assert.ok((await rows()).every((r) => !r.endedAt));
  } finally {
    writer.release();
  }
});

void test("a lifted deletion block still prevents confirmation, even when added after the page opened", async () => {
  const proof = proofOf(await unsubscribe(db, contact, user));
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [
    await suppressionHmac(email, blockKey),
  ]);
  assert.equal(await confirm(db, proof, user), false);
  assert.deepEqual(await offerConfirmation(db, user), { view: "support" });
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("missing marker or list switch cannot produce a success or a partial save", async () => {
  delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
  await assert.rejects(unsubscribe(db, contact, user));
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await assert.rejects(unsubscribe(db, contact, user));
  assert.deepEqual(await rows(), []);
});

void test("a copy or profile attached to an event after the offer holds every row", async () => {
  const proof = proofOf(await unsubscribe(db, contact, user));
  await pool.query(
    "INSERT INTO egghead_MarketingOptOut(id,eventKey,kind,identifier,source,refusedAt) SELECT UUID(),eventKey,'cio','profile',source,refusedAt FROM egghead_MarketingOptOut WHERE kind='user'",
  );
  assert.equal(await confirm(db, proof, user), false);
  assert.deepEqual(await offerConfirmation(db, user), { view: "support" });
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("a changed address or a different list key stops the click", async () => {
  const proof = proofOf(await unsubscribe(db, contact, user));
  await pool.execute("UPDATE egghead_User SET email=? WHERE id=?", ["moved@example.invalid", user]);
  try {
    assert.equal(await confirm(db, proof, user), false);
    process.env["EGGHEAD_MARKETING_HMAC_KEY"] = "another-key";
    assert.equal(await confirm(db, proof, user), false);
    await assert.rejects(unsubscribe(db, contact, user));
    assert.ok((await rows()).every((r) => !r.endedAt));
  } finally {
    await pool.execute("UPDATE egghead_User SET email=? WHERE id=?", [email, user]);
  }
});

void test("if the account insert fails the contact is rolled back too", async () => {
  await pool.query(
    "CREATE TRIGGER reject_account BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW BEGIN IF NEW.kind='user' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private details'; END IF; END",
  );
  try {
    await assert.rejects(unsubscribe(db, contact, user), { message: "1644" });
    assert.deepEqual(await rows(), []);
  } finally {
    await pool.query("DROP TRIGGER reject_account");
  }
});
