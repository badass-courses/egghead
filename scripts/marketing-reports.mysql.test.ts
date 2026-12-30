import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { ne } from "drizzle-orm";
import mysql from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { markerRow } from "../apps/web/src/marketing/marker";
import { parseReport } from "../apps/web/src/marketing/report";
import { saveReport } from "../apps/web/src/marketing/report-save";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_reports_test");
await setup.end();
const pool = mysql.createPool(new URL("/marketing_reports_test", url).href);
const db = drizzle(pool);
after(() => pool.end());
const key = "synthetic-marketing";
const block = "synthetic-block";
const contact = "co_123456789abcd";
const email = "member@example.invalid";
const hash = await suppressionHmac(email, key);
const data = { customer_id: contact, email_address: email, cio_id: "provider" };
const now = Math.floor(Date.now() / 1000);
const click = new Date(now * 1000 + 100);
const rows = () => db.select().from(stops).where(ne(stops.kind, "key")).orderBy(stops.kind);
await pool.query(
  readFileSync(
    new URL("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
    "utf8",
  ),
);
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE)",
);
await pool.query("INSERT INTO egghead_User (id,email) VALUES (?,?)", ["member", email]);
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY, liftedAt DATETIME)",
);
beforeEach(async () => {
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = block;
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await db.insert(stops).values(markerRow(key));
});
function report(
  fields: unknown = data,
  timestamp: unknown = now,
  event_id = "first",
  metric = "unsubscribed",
) {
  return parseReport(Buffer.from(JSON.stringify({ event_id, data: fields, timestamp, metric })));
}
async function clicked() {
  await db.insert(stops).values({
    id: "original",
    kind: "contact",
    identifier: contact,
    refusedAt: new Date(0),
    endedAt: click,
    endReason: "click",
    endingKey: "earlier",
    eventKey: "original",
    source: "mail-page",
  });
}
void test("contact, profile and address are saved atomically without assigning a member", async () => {
  const event = report();
  assert.equal(await saveReport(db, event), "saved");
  const saved = await rows();
  assert.deepEqual(
    saved.map((r) => [r.kind, r.identifier]),
    [
      ["address", hash],
      ["cio", "provider"],
      ["contact", contact],
    ],
  );
  assert.ok(
    saved.every((r) => r.source === "customerio-webhook" && r.refusedAt.getTime() === now * 1000),
  );
  await db.update(stops).set({ endedAt: click, endReason: "click" }).where(ne(stops.kind, "key"));
  assert.equal(await saveReport(db, event), "replay");
  assert.ok((await rows()).every((r) => r.endedAt));
});
void test("a profile or contact alone records a refusal for an unknown person", async () => {
  await saveReport(db, report({ identifiers: { id: contact } }));
  await saveReport(db, report({ identifiers: { cio_id: "other" } }, now, "another"));
  assert.deepEqual(
    (await rows()).map((r) => r.identifier),
    ["other", contact],
  );
});
void test("two simultaneous deliveries leave one set of rows and one result to act on", async () => {
  const results = await Promise.all([saveReport(db, report()), saveReport(db, report())]);
  assert.deepEqual(results.toSorted(), ["replay", "saved"]);
  assert.equal((await rows()).length, 3);
});
void test("an older direct unsubscribe for a known recipient counts even if it arrives after their click to resume", async () => {
  await clicked();
  assert.equal(await saveReport(db, report({ ...data, recipient: email }, now - 86400)), "saved");
  assert.equal((await rows()).filter((r) => !r.endedAt).length, 3);
});
void test("without a matched recipient an earlier echo cannot overturn the last click", async () => {
  await clicked();
  assert.equal(await saveReport(db, report(data, now - 1)), "older");
  assert.equal(
    await saveReport(
      db,
      report({ recipient: "unknown@example.invalid", customer_id: contact }, now - 1),
    ),
    "older",
  );
  assert.equal((await rows()).length, 1);
});
for (const timestamp of [now, 1, now + 86400, null, "not-a-time", true]) {
  void test(
    "an echo in the click second or without a reliable time counts (" + String(timestamp) + ")",
    async () => {
      await clicked();
      assert.equal(await saveReport(db, report(data, timestamp)), "saved");
    },
  );
}
for (const [kind, identifier] of [
  ["user", "member"],
  ["contact", contact],
  ["address", hash],
  ["cio", "provider"],
] as const) {
  void test("an already covered " + kind + " needs no second refusal for an echo", async () => {
    await db.insert(stops).values({
      id: "existing",
      kind,
      identifier,
      source: "mail-page",
      eventKey: "existing",
      refusedAt: new Date(),
    });
    assert.equal(await saveReport(db, report()), "covered");
    assert.equal((await rows()).length, 1);
  });
}
void test("a preference check waits after a recent click, then asks about the current channel again", async () => {
  await clicked();
  const event = report(data, now - 86400, "preference", "cio_subscription_preferences_changed");
  assert.equal(await saveReport(db, event), "recent");
  await db
    .update(stops)
    .set({ endedAt: new Date(Date.now() - 601000) })
    .where(ne(stops.kind, "key"));
  assert.equal(await saveReport(db, event), "saved");
});
void test("conflicting addresses stay apart from the contact and return one conflict on repeated delivery", async () => {
  const event = report({ ...data, recipient: "other@example.invalid" });
  const outcomes = await mapInOrder(Array.from({ length: 5 }), () => saveReport(db, event));
  assert.deepEqual(outcomes, ["conflict", "replay", "replay", "replay", "replay"]);
  const saved = await rows();
  assert.equal(saved.length, 4);
  assert.equal(new Set(saved.map((r) => r.eventKey)).size, 3);
  assert.ok(saved.every((r) => r.source === "customerio-conflict" && r.kind !== "user"));
});
void test("a failed address write rolls back the whole conflict and a retry can save it", async () => {
  const event = report({ ...data, recipient: "other@example.invalid" });
  await pool.query(
    "CREATE TRIGGER refuse_address BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW BEGIN IF NEW.kind='address' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic failure'; END IF; END",
  );
  try {
    await assert.rejects(saveReport(db, event), { errno: 1644 });
    assert.deepEqual(await rows(), []);
  } finally {
    await pool.query("DROP TRIGGER refuse_address");
  }
  assert.equal(await saveReport(db, event), "conflict");
  assert.equal((await rows()).length, 4);
});
void test("an incomplete click record cannot override a refusal", async () => {
  await clicked();
  await db.update(stops).set({ endingKey: null }).where(ne(stops.kind, "key"));
  assert.equal(await saveReport(db, report(data, now - 1)), "saved");
});
void test("a proven conflicting link does not let a covered ID hide the other address", async () => {
  await db.insert(stops).values([
    {
      id: "contact",
      kind: "contact",
      identifier: contact,
      source: "mail-page",
      eventKey: "existing",
      refusedAt: new Date(),
    },
    {
      id: "address",
      kind: "address",
      identifier: "other-hash",
      source: "customerio-link",
      eventKey: "existing",
      refusedAt: new Date(),
    },
  ]);
  assert.equal(await saveReport(db, report()), "conflict");
  assert.ok(
    (await rows()).some((r) => r.identifier === hash && r.source === "customerio-conflict"),
  );
});
void test("a deletion block still stands after a lift and never puts the address back", async () => {
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [
    await suppressionHmac(email, block),
  ]);
  await saveReport(db, report());
  assert.deepEqual(
    (await rows()).map((r) => r.kind),
    ["cio", "contact"],
  );
  assert.equal(await saveReport(db, report({ recipient: email }, now, "blocked")), "blocked");
});
void test("a disabled list, wrong key or expired request cannot leave a partial choice", async () => {
  const event = report();
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "false";
  await assert.rejects(saveReport(db, event));
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = "different";
  await assert.rejects(saveReport(db, event));
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  await assert.rejects(saveReport(db, event, AbortSignal.abort()));
  assert.deepEqual(await rows(), []);
});
