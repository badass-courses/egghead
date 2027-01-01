import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, test, type TestContext } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { ne } from "drizzle-orm";
import mysql, { type PoolConnection, type RowDataPacket } from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { readPreference } from "../apps/web/src/coursebuilder/customer-io";
import {
  closeMarketingListDatabase,
  getMarketingListDatabase,
} from "../apps/web/src/marketing/list-database";
import { markerRow } from "../apps/web/src/marketing/marker";
import { parseReport } from "../apps/web/src/marketing/report";
import { saveReport } from "../apps/web/src/marketing/report-save";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { runPreferenceJob } from "../apps/web/test/content/marketing-preference-job";
import { marked, relaySettings } from "../apps/web/test/content/marketing-relay";
import { liftColumns, suppressionTable } from "./marketing-lift-fixture";
import { useSiteLogins } from "./marketing-logins";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_reports_test");
await setup.end();
const testUrl = new URL("/marketing_reports_test", url).href;
const pool = mysql.createPool(testUrl);
await useSiteLogins(pool, testUrl);
const db = getMarketingListDatabase();
after(closeMarketingListDatabase);
after(() => pool.end());
const key = "synthetic-marketing";
const block = "synthetic-block";
const contact = "co_123456789abcd";
const email = "member@example.invalid";
const hash = await suppressionHmac(email, key);
const data = { customer_id: contact, email_address: email, cio_id: "provider" };
const now = Math.floor(Date.now() / 1000);
const click = new Date((now - 5) * 1000 + 100);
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
await pool.query(suppressionTable);
await pool.query(liftColumns);
beforeEach(async () => {
  Object.assign(process.env, relaySettings);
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
async function clicked(
  kind: "user" | "contact" | "cio" = "contact",
  identifier = contact,
  endedAt = click,
) {
  await db.insert(stops).values({
    id: "original",
    kind,
    identifier,
    refusedAt: new Date(0),
    endedAt,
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
void test("a later click takes precedence over an older direct report", async (t) => {
  await clicked();
  const log = t.mock.method(console, "info", () => {});
  assert.equal(
    await saveReport(db, report({ ...data, recipient: email }, now - 86400)),
    "superseded",
  );
  assert.equal((await rows()).filter((r) => !r.endedAt).length, 0);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_report count=1 superseded"]],
  );
});
void test("a later click on a conflicting contact leaves the other address refused, even on replay", async () => {
  await clicked();
  await db.insert(stops).values({
    id: "other-address",
    kind: "address",
    identifier: "other-hash",
    source: "customerio-link",
    eventKey: "original",
    refusedAt: new Date(0),
  });
  const event = report({ recipient: email, customer_id: contact }, now - 60);
  assert.equal(await saveReport(db, event), "conflict");
  assert.equal(await saveReport(db, event), "conflict");
  const saved = (await rows()).filter((r) => r.source === "customerio-conflict");
  assert.deepEqual(
    saved.map((r) => [r.kind, r.identifier]),
    [["address", hash]],
  );
});

void test("a late direct notice keeps the profile when only its address was released", async () => {
  await db.insert(stops).values({
    id: "release",
    kind: "address",
    identifier: hash,
    source: "mail-page",
    eventKey: "released",
    refusedAt: new Date(0),
    endedAt: click,
    endReason: "release",
  });
  assert.equal(
    await saveReport(db, report({ recipient: email }, now - 60, "address-only")),
    "superseded",
  );
  assert.equal(await saveReport(db, report({ ...data, recipient: email }, now - 60)), "saved");
  assert.deepEqual(
    (await rows()).filter((r) => !r.endedAt).map((r) => r.kind),
    ["cio", "contact"],
  );
});

void test("a later end on the contact also covers unfamiliar and malformed recipients", async () => {
  await clicked();
  await mapInOrder(["unknown@example.invalid", "malformed"], async (recipient) => {
    const event = report({ recipient, customer_id: contact }, now - 6, recipient);
    assert.equal(await saveReport(db, event), "superseded");
  });
  assert.equal((await rows()).filter((r) => !r.endedAt).length, 0);
});
void test("an unknown recipient counts even if the contact already has a refusal", async () => {
  await saveReport(db, report({ customer_id: contact }));
  const recipient = "unknown@example.invalid";
  const event = report(
    { recipient, customer_id: contact.toUpperCase(), cio_id: "new" },
    now,
    "direct",
  );
  assert.equal(await saveReport(db, event), "saved");
  assert.deepEqual(
    (await rows()).filter((r) => r.eventKey === event.key).map((r) => r.identifier),
    [await suppressionHmac(recipient, key), "new", contact],
  );
});
for (const complete of [false, true]) {
  void test(
    "global unsubscribe with empty choices when every identity is covered: " + String(complete),
    async (t) => {
      t.mock.method(globalThis, "fetch", async () =>
        marked(
          Response.json({
            customer: {
              id: contact,
              cio_id: "provider",
              unsubscribed: true,
              attributes: { email, cio_subscription_preferences: {} },
            },
          }),
        ),
      );
      await saveReport(db, report(complete ? data : { customer_id: contact }));
      const event = await readPreference(
        report(data, now, "second", "cio_subscription_preferences_changed"),
      );
      assert.equal(event.status, "refused");
      assert.equal(await saveReport(db, event.report), complete ? "covered" : "saved");
      assert.equal((await rows()).length, complete ? 3 : 4);
    },
  );
}

void test("a case mismatch on lookup stays separate even though contacts are stored lowercase", async () => {
  const event = {
    ...report(data, now, "case", "cio_subscription_preferences_changed"),
    contacts: [contact, contact.toUpperCase()],
  };
  assert.equal(await saveReport(db, event), "conflict");
  const saved = await rows();
  assert.deepEqual(
    saved.map((row) => row.identifier),
    [hash, "provider", contact],
  );
  assert.equal(new Set(saved.map((row) => row.eventKey)).size, 3);
});

function customer(id: string, cio_id: string, address: string, unsubscribed: boolean) {
  return {
    id,
    identifiers: { id, cio_id, email: address },
    attributes: { cio_id, email: address, unsubscribed: String(unsubscribed) },
    unsubscribed,
  };
}

void test("the same delayed unsubscribe saves one refusal, even if mail is on again on replay", async (t) => {
  const event = report();
  let stopped = false;
  const read = t.mock.method(globalThis, "fetch", async () =>
    marked(Response.json({ customer: customer(contact, "provider", email, stopped) })),
  );
  const alarm = t.mock.method(console, "error", () => {});
  const deliver = (off: boolean) => {
    stopped = false;
    return runPreferenceJob(event, async () => {
      stopped = off;
    });
  };
  assert.equal((await deliver(true)).result, "saved");
  const saved = await rows();
  assert.deepEqual(
    saved.map((row) => row.identifier),
    [hash, "provider", contact],
  );
  assert.ok(saved.every((row) => row.eventKey === event.key && !row.endedAt));
  assert.equal((await deliver(true)).result, "replay");
  assert.equal((await deliver(false)).result, "replay");
  assert.equal(read.mock.callCount(), 6);
  assert.deepEqual(await rows(), saved);
  assert.equal(alarm.mock.callCount(), 0);
});

for (const metric of ["unsubscribed", "cio_subscription_preferences_changed"]) {
  void test(
    "a delayed profile change is saved once for a recipient with no time: " + metric,
    async (t) => {
      const event = report({ ...data, recipient: email }, null, "delayed", metric);
      let stopped = false;
      const read = t.mock.method(globalThis, "fetch", async () =>
        marked(Response.json({ customer: customer(contact, "provider", email, stopped) })),
      );
      const alarm = t.mock.method(console, "error", () => {});
      const run = () =>
        runPreferenceJob(event, async () => {
          stopped = true;
        });
      assert.equal((await run()).result, "saved");
      assert.equal(read.mock.callCount(), 2);
      const saved = await rows();
      assert.deepEqual(
        saved.map((row) => row.identifier),
        [hash, "provider", contact],
      );
      assert.ok(saved.every((row) => row.eventKey === event.key));
      stopped = false;
      assert.equal((await run()).result, "replay");
      assert.deepEqual(await rows(), saved);
      assert.equal(alarm.mock.callCount(), 0);
    },
  );
}

void test("a fast sender clock cannot overwrite a later restart", async (t) => {
  // A noon refusal stamped 12:04 arrives at 12:02, after a 12:01 restart.
  const noon = Math.floor(Date.now() / 1000) - 120;
  await clicked("contact", contact, new Date((noon + 60) * 1000));
  const before = await rows();
  const event = report({ ...data, recipient: email }, noon + 240);
  assert.equal(event.time, null);
  let stopped = true;
  const read = t.mock.method(globalThis, "fetch", async () =>
    marked(Response.json({ customer: customer(contact, "provider", email, stopped) })),
  );
  const run = await runPreferenceJob(event, async () => {
    stopped = false;
  });
  assert.equal(run.result, "unchanged");
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(await rows(), before);
});

void test("a click during the profile wait still has to be confirmed", async (t) => {
  let stopped = false;
  t.mock.method(globalThis, "fetch", async () =>
    marked(Response.json({ customer: customer(contact, "provider", email, stopped) })),
  );
  const run = await runPreferenceJob(report(data, now - 60), async () => {
    await clicked("user", "member");
    stopped = true;
  });
  assert.ok(run.error && typeof run.error === "object" && "message" in run.error);
  assert.equal(run.error.message, "Restart not confirmed");
  assert.deepEqual(
    (await rows()).map((row) => row.id),
    ["original"],
  );
});

async function lookup(
  t: TestContext,
  event: ReturnType<typeof report>,
  ...answers: ReturnType<typeof customer>[]
) {
  t.mock.method(globalThis, "fetch", async () => {
    const next = answers.shift();
    assert.ok(next, "unexpected lookup");
    return marked(Response.json({ customer: next }));
  });
  const read = await readPreference(event);
  assert.equal(read.status, "refused");
  assert.equal(answers.length, 0);
  return read.report;
}

for (const timestamp of [now - 86400, now, now + 86400, null, "bad"]) {
  void test(
    "a contact-only echo finds the member's pending restart regardless of time " +
      String(timestamp),
    async (t) => {
      await clicked("user", "member");
      const event = await lookup(
        t,
        report({ customer_id: contact }, timestamp),
        customer(contact, "provider", email, true),
      );
      assert.equal(await saveReport(db, event), "recheck");
      assert.equal((await rows()).length, 1);
    },
  );
}

void test("a profile read for an open contact still records the new address", async (t) => {
  await saveReport(
    db,
    report({ customer_id: contact }, now, "old", "cio_subscription_preferences_changed"),
  );
  const event = await lookup(
    t,
    report({ customer_id: contact, email_address: email }),
    customer(contact, "provider", email, true),
  );
  assert.equal(await saveReport(db, event), "saved");
  assert.deepEqual(
    (await rows()).filter((row) => row.eventKey === event.key).map((row) => row.identifier),
    [hash, "provider", contact],
  );
});

const otherAddress = "other@example.invalid";
const otherHash = await suppressionHmac(otherAddress, key);
for (const firstPending of [true, false]) {
  void test(
    "only the other profile's own refusal is saved while a restart waits, first pending " +
      String(firstPending),
    async (t) => {
      await clicked(firstPending ? "contact" : "cio", firstPending ? contact : "other");
      const event = await lookup(
        t,
        report({ customer_id: contact, cio_id: "other" }),
        customer(contact, "provider", email, !firstPending),
        customer("another", "other", otherAddress, firstPending),
      );
      assert.equal(await saveReport(db, event), "conflict-recheck");
      const saved = await rows();
      const open = saved.filter((row) => !row.endedAt);
      assert.deepEqual(
        open.map((row) => row.identifier),
        firstPending ? [otherHash, "other", "another"] : [hash, "provider", contact],
      );
      assert.equal(new Set(open.map((row) => row.eventKey)).size, 3);
      assert.ok(
        open.every((row) => row.source === "customerio-conflict" && row.eventKey !== event.key),
      );
      assert.equal(await saveReport(db, event), "conflict-recheck");
      assert.deepEqual(await rows(), saved);
    },
  );
}
void test("the pending profile's old flag cannot refuse for a profile that allows mail", async (t) => {
  await clicked();
  const event = await lookup(
    t,
    report({ customer_id: contact, cio_id: "other" }),
    customer(contact, "provider", email, true),
    customer("another", "other", otherAddress, false),
  );
  assert.equal(await saveReport(db, event), "conflict-recheck");
  assert.deepEqual(
    (await rows()).map((row) => row.id),
    ["original"],
  );
});
void test("a confirmed restart allows the remaining refusal without repeating the other profile", async (t) => {
  await clicked();
  const event = await lookup(
    t,
    report({ customer_id: contact, cio_id: "other" }),
    customer(contact, "provider", email, true),
    customer("another", "other", otherAddress, true),
  );
  assert.equal(await saveReport(db, event), "conflict-recheck");
  const partial = (await rows()).filter((row) => !row.endedAt);
  assert.deepEqual(
    partial.map((row) => row.identifier),
    [otherHash, "other", "another"],
  );
  const confirmed = { confirmedRestartKey: "earlier" };
  assert.equal(await saveReport(db, event, undefined, confirmed), "conflict");
  const finished = await rows();
  assert.equal(finished.length, 7);
  assert.ok(partial.every((row) => finished.some((saved) => saved.id === row.id)));
  assert.equal(new Set(finished.filter((row) => !row.endedAt).map((row) => row.eventKey)).size, 6);
  assert.equal(await saveReport(db, event, undefined, confirmed), "conflict");
  assert.deepEqual(await rows(), finished);
});
void test("without a click a conflict still saves each identifier separately", async (t) => {
  const event = await lookup(
    t,
    report({ customer_id: contact, cio_id: "other" }),
    customer(contact, "provider", email, false),
    customer("another", "other", otherAddress, true),
  );
  assert.equal(await saveReport(db, event), "conflict");
  const saved = await rows();
  assert.equal(saved.length, 6);
  assert.equal(new Set(saved.map((row) => row.eventKey)).size, 6);
});
void test("an unconfirmed click still waits after ten minutes and only its own confirmation counts", async () => {
  await clicked();
  const event = report(data, now - 86400, "preference", "cio_subscription_preferences_changed");
  assert.equal(await saveReport(db, event), "recheck");
  await db
    .update(stops)
    .set({ endedAt: new Date(Date.now() - 601000) })
    .where(ne(stops.kind, "key"));
  assert.equal(await saveReport(db, event), "recheck");
  assert.equal(await saveReport(db, event, undefined, { confirmedRestartKey: "other" }), "recheck");
  assert.equal((await rows()).length, 1);
  assert.equal(await saveReport(db, event, undefined, { confirmedRestartKey: "earlier" }), "saved");
  assert.equal((await rows()).filter((row) => !row.endedAt).length, 3);
});
void test("a later unsubscribe with a recipient takes effect while a restart is pending", async () => {
  await clicked();
  assert.equal(await saveReport(db, report({ ...data, recipient: email })), "saved");
  assert.equal((await rows()).filter((row) => !row.endedAt).length, 3);
});
void test("conflicting addresses stay apart from the contact and repeat the alert without adding records", async () => {
  const event = report({ ...data, recipient: "other@example.invalid" });
  const outcomes = await mapInOrder(Array.from({ length: 5 }), () => saveReport(db, event));
  assert.deepEqual(outcomes, Array(5).fill("conflict"));
  const saved = await rows();
  assert.equal(saved.length, 4);
  assert.equal(new Set(saved.map((r) => r.eventKey)).size, 4);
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
  assert.equal(
    await saveReport(db, report(data, now - 1, "notice", "cio_subscription_preferences_changed")),
    "saved",
  );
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
void test("a block protects every identifier while the account still exists", async () => {
  await pool.execute("INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'fixture')", [
    await suppressionHmac(email, block),
  ]);
  const event = report({ ...data, recipient: email });
  assert.equal(await saveReport(db, event), "blocked");
  assert.deepEqual(await rows(), []);
});

async function lift(address = email, source = "fixture") {
  await pool.execute(
    `INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt,liftedSource)
     VALUES (?,?,'2020-02-01','self sign-in')`,
    [await suppressionHmac(address, block), source],
  );
}

for (const method of ["self sign-in", "returned on rails"]) {
  void test(
    "a lift keeps the contact and profile but omits the address after " + method,
    async () => {
      if (method === "self sign-in") await lift();
      else
        await pool.execute(
          `INSERT INTO egghead_ErasureSuppression
       (hmac,source,liftedAt,liftedSource,railsReturnedAt,railsReturnedUserId)
       VALUES (?,'fixture','2020-02-01','returned on rails','2020-01-01','42')`,
          [await suppressionHmac(email, block)],
        );
      const event = report({ ...data, recipient: email });
      assert.equal(await saveReport(db, event), "saved");
      assert.equal(await saveReport(db, event), "replay");
      assert.deepEqual(
        (await rows()).map((r) => [r.kind, r.identifier]),
        [
          ["cio", "provider"],
          ["contact", contact],
        ],
      );
    },
  );
}

void test("a lifted address on its own still needs review", async () => {
  await lift();
  assert.equal(await saveReport(db, report({ recipient: email })), "blocked");
  assert.deepEqual(await rows(), []);
});

void test("a lift without a current member keeps the whole report blocked", async () => {
  await lift(otherAddress);
  assert.equal(
    await saveReport(
      db,
      report({ customer_id: contact, cio_id: "provider", recipient: otherAddress }),
    ),
    "blocked",
  );
  assert.deepEqual(await rows(), []);
});

void test("a second erasure closes the lift for the whole report", async () => {
  await lift();
  await pool.execute("UPDATE egghead_ErasureSuppression SET reErasedAt='2020-02-02' WHERE hmac=?", [
    await suppressionHmac(email, block),
  ]);
  assert.equal(await saveReport(db, report({ ...data, recipient: email })), "blocked");
  assert.deepEqual(await rows(), []);
});

void test("a request to Support for no contact still blocks every identifier after a lift", async () => {
  await lift(email, "support_do_not_contact");
  assert.equal(await saveReport(db, report({ ...data, recipient: email })), "blocked");
  assert.deepEqual(await rows(), []);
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

void test("an address linked to other numbers keeps each reported identity separate", async () => {
  await db.insert(stops).values([
    {
      id: "linked",
      kind: "address",
      identifier: hash,
      source: "customerio-link",
      eventKey: "old",
      refusedAt: new Date(),
    },
    {
      id: "other",
      kind: "contact",
      identifier: "different",
      source: "mail-page",
      eventKey: "old",
      refusedAt: new Date(),
    },
  ]);
  const event = report({ ...data, recipient: email });
  assert.equal(await saveReport(db, event), "conflict");
  assert.equal(await saveReport(db, event), "conflict");
  const saved = (await rows()).filter((r) => r.source === "customerio-conflict");
  assert.deepEqual(
    saved.map((r) => r.identifier),
    [hash, "provider", contact],
  );
  assert.equal(new Set(saved.map((r) => r.eventKey)).size, 3);
});

void test("a preference read with different IDs keeps all identities separate, even on retry", async () => {
  const event = {
    ...report(data, now, "notice", "cio_subscription_preferences_changed"),
    contacts: [contact, "another"],
    profiles: ["provider", "different"],
  };
  assert.equal(await saveReport(db, event), "conflict");
  assert.equal(await saveReport(db, event), "conflict");
  const saved = await rows();
  assert.deepEqual(
    saved.map((r) => r.identifier).toSorted(),
    [hash, "provider", "different", contact, "another"].toSorted(),
  );
  assert.equal(new Set(saved.map((r) => r.eventKey)).size, 5);
  assert.ok(saved.every((r) => r.source === "customerio-conflict"));
});

async function waitForUserLock(owner: PoolConnection, receiver: PoolConnection) {
  const deadline = Date.now() + 5000;
  async function observe(): Promise<string> {
    const [waiting] = await owner.execute<RowDataPacket[]>(
      "SELECT trx_isolation_level AS level FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=? AND trx_state='LOCK WAIT'",
      [receiver.threadId],
    );
    if (waiting[0]) return String(waiting[0]["level"]);
    if (Date.now() > deadline) assert.fail("Expected the receiver to wait for the second member");
    await new Promise((resolve) => setTimeout(resolve, 150));
    return observe();
  }
  return observe();
}

for (const isolation of ["READ COMMITTED", "REPEATABLE READ"]) {
  void test("different events can be inserted together under " + isolation, async () => {
    const connections = await Promise.all(Array.from({ length: 5 }, () => pool.getConnection()));
    try {
      const outcomes = await Promise.all(
        connections.map(async (connection, index) => {
          await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL " + isolation);
          return saveReport(
            drizzle(connection),
            report({ customer_id: "contact-" + index }, now, "event-" + index),
            undefined,
            { retries: 0 },
          );
        }),
      );
      assert.deepEqual(outcomes, Array(5).fill("saved"));
      assert.equal((await rows()).length, 5);
    } finally {
      for (const connection of connections) connection.destroy();
    }
  });

  void test(
    "two addresses lock both members before checking deletion under " + isolation,
    async () => {
      const second = "second@example.invalid";
      const owner = await pool.getConnection();
      const receiver = await pool.getConnection();
      const log: string[] = [];
      const reporting = drizzle(receiver, {
        logger: {
          logQuery: (query) => {
            log.push(query);
          },
        },
      });
      let delivery;
      try {
        await owner.query("INSERT INTO egghead_User VALUES ('second', ?)", [second]);
        await Promise.all(
          [owner, receiver].map((connection) =>
            connection.query("SET SESSION TRANSACTION ISOLATION LEVEL " + isolation),
          ),
        );
        await owner.beginTransaction();
        await owner.query("SELECT id FROM egghead_User WHERE email=? FOR UPDATE", [second]);
        delivery = saveReport(reporting, report({ ...data, recipient: second }), undefined, {
          retries: 0,
        });
        const level = await waitForUserLock(owner, receiver);
        assert.equal(level, "READ COMMITTED");
        assert.equal(log.filter((line) => line.includes("egghead_User")).length, 2);
        assert.equal(
          log.some((line) => line.includes("egghead_ErasureSuppression")),
          false,
        );
        await owner.execute(
          "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'fixture')",
          [await suppressionHmac(second, block)],
        );
        await owner.commit();
        assert.equal(await delivery, "blocked");
        assert.deepEqual(await rows(), []);
      } finally {
        await owner.rollback();
        await delivery?.catch(() => undefined);
        await owner.query("DELETE FROM egghead_User WHERE id='second'");
        owner.destroy();
        receiver.destroy();
      }
    },
  );
}
