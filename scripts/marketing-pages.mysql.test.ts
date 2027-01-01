import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { sql } from "drizzle-orm";
import mysql, { type PoolConnection } from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { markerRow } from "../apps/web/src/marketing/marker";
import { saveMarketingOptOut } from "../apps/web/src/marketing/opt-out";
import { confirm, offerConfirmation, unsubscribe } from "../apps/web/src/marketing/page-choices";
import {
  closeMarketingListDatabase,
  getMarketingListDatabase,
} from "../apps/web/src/marketing/list-database";
import { mailPage } from "../apps/web/src/marketing/page-html";
import { useSiteLogins } from "./marketing-logins";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_pages_test");
await setup.end();
const testUrl = new URL("/marketing_pages_test", url).href;
const pool = mysql.createPool(testUrl);
await useSiteLogins(pool, testUrl);
const db = getMarketingListDatabase();
after(closeMarketingListDatabase);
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

void test("only the current visit can undo the choice and a repeated click succeeds", async () => {
  const first = await unsubscribe(db, contact, null);
  const proof = proofOf(first);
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

async function waitForLock(holder: PoolConnection, waiter: PoolConnection) {
  const deadline = Date.now() + 5000;
  async function observe(): Promise<void> {
    const [waiting] = await holder.execute(
      "SELECT 1 FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=? AND trx_state='LOCK WAIT'",
      [waiter.threadId],
    );
    if (Array.isArray(waiting) && waiting.length) return;
    if (Date.now() > deadline) assert.fail("Expected a competing lock");
    await new Promise((resolve) => setTimeout(resolve, 150));
    return observe();
  }
  await observe();
}

async function competing(work: (first: PoolConnection, second: PoolConnection) => Promise<void>) {
  const first = await pool.getConnection();
  const second = await pool.getConnection();
  try {
    await first.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await second.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await work(first, second);
  } finally {
    first.destroy();
    second.destroy();
  }
}

void test("an overlapping visit invalidates the first receipt and reloads stop at two refusals", async () => {
  await competing(async (a, b) => {
    let later: ReturnType<typeof unsubscribe> | undefined;
    const proof = await drizzle(a).transaction(async (tx) => {
      const first = proofOf(await unsubscribe(tx, contact, null));
      later = unsubscribe(drizzle(b), contact, null);
      await waitForLock(a, b);
      return first;
    });
    assert.deepEqual(await later, { view: "saved", signedIn: false });
    assert.equal(await confirm(db, proof, null), false);
    await expectUnsubscribedWithoutUndo(null);
    assert.equal((await rows()).filter((r) => !r.endedAt).length, 2);
  });
});

void test("a second link for the same member invalidates the first undo even for a different contact", async () => {
  const proof = proofOf(await unsubscribe(db, contact, user));
  const second = "co_abcdefghijklm";
  assert.deepEqual(await unsubscribe(db, second, user), { view: "saved", signedIn: true });
  assert.equal(await confirm(db, proof, user), false);
  await unsubscribe(db, second, user);
  const open = (await rows()).filter((row) => !row.endedAt);
  assert.equal(open.filter((row) => row.kind === "user").length, 2);
  assert.equal(open.filter((row) => row.kind === "address").length, 2);
  assert.equal(open.filter((row) => row.identifier === second).length, 2);
});

for (const missing of ["deleted member", "blank email"]) {
  void test(`a session with a ${missing} saves only the contact and cannot confirm`, async () => {
    if (missing === "blank email")
      await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?, '')", [missing]);
    const saved = await unsubscribe(db, contact, missing);
    assert.deepEqual(saved, { view: "saved", signedIn: false });
    assert.doesNotMatch(await mailPage(saved).text(), /<button|name="proof"/);
    assert.deepEqual(
      (await rows()).map((row) => row.kind),
      ["contact"],
    );
    await assert.rejects(offerConfirmation(db, missing));
    const other = await unsubscribe(db, "co_abcdefghijklm", null);
    await assert.rejects(confirm(db, proofOf(other), missing));
    assert.ok((await rows()).every((row) => !row.endedAt));
  });
}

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
  assert.equal(
    html.includes("We’ve unsubscribed the account you’re signed in with"),
    userId !== null,
  );
  assert.ok(html.includes("An email that’s already on its way may still arrive."));
  assert.equal(html.includes("If they keep coming"), userId === null);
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
  await competing(async (a, b) => {
    let clicking: Promise<boolean> | undefined;
    await drizzle(a).transaction(async (tx) => {
      await tx.execute(
        sql`INSERT INTO egghead_MarketingOptOut(id,eventKey,kind,identifier,source,refusedAt) VALUES(UUID(),'other','contact',${contact},'other',NOW())`,
      );
      clicking = confirm(drizzle(b), proof, user);
      await waitForLock(a, b);
    });
    assert.equal(await clicking, false);
    assert.ok((await rows()).every((r) => !r.endedAt));
  });
});

void test("a refusal waiting for confirmation to commit remains open afterwards", async () => {
  const proof = proofOf(await unsubscribe(db, contact, null));
  await competing(async (a, b) => {
    let later: ReturnType<typeof unsubscribe> | undefined;
    await drizzle(a).transaction(async (tx) => {
      assert.equal(await confirm(tx, proof, null), true);
      later = unsubscribe(drizzle(b), contact, null);
      await waitForLock(a, b);
    });
    assert.equal((await later)?.view, "saved");
    assert.equal(await confirm(db, proof, null), false);
    assert.equal((await rows()).filter((r) => !r.endedAt).length, 1);
  });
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
  } finally {
    await pool.execute("UPDATE egghead_User SET email=? WHERE id=?", [email, user]);
  }
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = "another-key";
  assert.equal(await confirm(db, proof, user), false);
  await assert.rejects(unsubscribe(db, contact, user));
  assert.ok((await rows()).every((r) => !r.endedAt));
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
