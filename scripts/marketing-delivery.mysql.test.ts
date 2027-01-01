import assert from "node:assert/strict";
import { liftColumns, suppressionTable } from "./marketing-lift-fixture";
import { useSiteLogins } from "./marketing-logins";
import { runDeliveryJob } from "../apps/web/test/content/marketing-delivery-job";
import {
  marked,
  ownProfile,
  relayCall,
  relayFailures,
  relaySettings,
} from "../apps/web/test/content/marketing-relay";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { drizzle } from "drizzle-orm/mysql2";
import { ne } from "drizzle-orm";
import mysql from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import {
  closeMarketingListDatabase,
  getMarketingListDatabase,
} from "../apps/web/src/marketing/list-database";
import { markerRow } from "../apps/web/src/marketing/marker";
import { unsubscribe } from "../apps/web/src/marketing/page-choices";
import { saveMarketingOptOut } from "../apps/web/src/marketing/opt-out";
import { inngest } from "../apps/web/src/inngest/client";
import { deliverRefusal } from "../apps/web/src/marketing/delivery";
import { recoveryPage } from "../apps/web/src/marketing/delivery-recovery";
import { parseReport } from "../apps/web/src/marketing/report";
import { saveReport } from "../apps/web/src/marketing/report-save";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { marketingSavedChoice } from "../apps/web/src/db/marketing-opt-out";
import { z } from "zod";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

const databaseUrl = process.env["MARKETING_MYSQL_URL"];
if (!databaseUrl) throw new Error("Use a disposable local marketing_test");
assert.equal(assertLocalDockerDatabaseUrl(databaseUrl).database, "marketing_test");
const setup = await mysql.createConnection(databaseUrl);
await setup.query("CREATE DATABASE marketing_delivery_test");
await setup.end();
const testUrl = new URL("/marketing_delivery_test", databaseUrl).href;
const pool = mysql.createPool(testUrl);
await useSiteLogins(pool, testUrl);
const db = getMarketingListDatabase();
after(closeMarketingListDatabase);
after(() => pool.end());
const key = "synthetic-marketing";
const block = "synthetic-block";
const contact = "co_123456789abcd";
const email = "member@example.invalid";
const rows = () => db.select().from(stops).where(ne(stops.kind, "key")).orderBy(stops.id);
const migration = (name: string) =>
  readFileSync(new URL("../apps/web/src/" + name, import.meta.url), "utf8");
await pool.query(migration("marketing/migrations/0001-marketing-opt-out.sql"));
const ddl = migration("marketing/migrations/0002-marketing-delivery.sql")
  .replace(/^--.*$/gm, "")
  .split(";")
  .filter((s) => s.trim());
await pool.query(ddl[0] ?? "");
await pool.query(ddl[1] ?? "");
const deliveryMigration = migration("marketing/migrations/0003-marketing-delivered.sql");
await pool.query(deliveryMigration);

await pool.query(migration("signup/migrations/0004-member-email-change.sql"));
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, createdAt DATETIME(3))",
);
await pool.query(suppressionTable);
await pool.query(liftColumns);
const jobs: unknown[] = [];
beforeEach(async (t) => {
  Object.assign(process.env, {
    EGGHEAD_RUNTIME: "local",
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_PAGES: "true",
    EGGHEAD_MARKETING_CONFIRM: "false",
    EGGHEAD_MARKETING_DELIVERY: "true",
    EGGHEAD_MARKETING_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: block,
    ...relaySettings,
  });
  jobs.length = 0;
  if (!("mock" in t)) throw new Error("Test required");
  t.mock.method(inngest, "send", async (event: unknown) => {
    jobs.push(event);
    return { ids: ["accepted"] };
  });
  await pool.query("DELETE FROM egghead_MarketingSavedChoice");
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await pool.query("DELETE FROM egghead_User");
  await pool.query("DELETE FROM egghead_MemberEmailChange");
  await pool.query("INSERT INTO egghead_User VALUES (?,?, '2021-01-01')", ["member", email]);
  await db.insert(stops).values(markerRow(key));
});

void test("delivery starts pending and rolling back before use preserves the refusal", async () => {
  await visit();
  const [initial] = await pool.query(
    "SELECT deliveredAt FROM egghead_MarketingOptOut WHERE kind='contact'",
  );
  assert.deepEqual(initial, [{ deliveredAt: null }]);
  const undo = deliveryMigration.split("-- Rollback SQL")[1]?.trim().replace(/^-- /gm, "");
  assert.ok(undo);
  await pool.query(undo);
  try {
    delete process.env["EGGHEAD_MARKETING_DELIVERY"];
    await unsubscribe(db, contact, null);
    assert.equal((await rows()).length, 2);
  } finally {
    await pool.query(deliveryMigration);
  }
});

void test("an imported stop cannot replace the visitor's own event", async () => {
  await saveMarketingOptOut(db, {
    source: "import",
    eventId: "import",
    contactGuids: [contact],
    refusedAt: new Date(0),
  });
  await unsubscribe(db, contact, null);
  const open = await rows();
  assert.equal(open.length, 2);
  const visit = open.find((r) => r.source === "mail-page");
  assert.ok(visit);
  assert.deepEqual(jobs, [{ name: "egghead/marketing.deliver", data: { refusalId: visit.id } }]);
});

type Settings = Record<string, Record<string, boolean | string>>;
function profile(
  cio_id = "profile-A",
  id = contact,
  address = email,
  choices: Settings = { topics: { topic_5: false } },
) {
  return {
    identifiers: { id, cio_id, email: address },
    unsubscribed: false,
    attributes: {
      cio_subscription_preferences: JSON.stringify(choices),
      _cio_subscription_preferences_computed: { topics: { topic_7: true } },
    },
  };
}

function provider(t: import("node:test").TestContext, people = [profile()]) {
  const writes: string[] = [];
  const reads: string[] = [];
  const behavior = {
    ignore: false,
    gone: false,
    failure: undefined as undefined | (() => Response),
    failsAt: (_call: ReturnType<typeof relayCall>): boolean => true,
    onRead: async (_id: string) => {},
    onWrite: async (_id: string) => {},
    /** Whom a search for our test profile finds. */
    own: [ownProfile.cio],
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const call = relayCall(url, init);
    if (behavior.failure && behavior.failsAt(call)) return behavior.failure();
    if (call.stop !== undefined) {
      const id = call.stop;
      writes.push(id);
      const person = people.find((p) => p.identifiers.cio_id === id);
      assert.ok(person);
      await behavior.onWrite(id);
      if (!behavior.ignore) {
        person.unsubscribed = true;
        person.attributes.cio_subscription_preferences = "";
      }
      if (behavior.gone) people.splice(people.indexOf(person), 1);
      return marked(Response.json({}));
    }
    reads.push(JSON.stringify(call));
    if (call.find === ownProfile.email)
      return marked(Response.json({ results: behavior.own.map((cio_id) => ({ cio_id })) }));
    if (call.find !== undefined)
      return marked(
        Response.json({
          results: people
            .filter((p) => p.identifiers.email === call.find)
            .map((p) => ({ cio_id: p.identifiers.cio_id })),
        }),
      );
    const { id, by } = call.person;
    await behavior.onRead(id);
    const field = by === "cio" ? "cio_id" : "id";
    const customer = people.find((p) => p.identifiers[field] === id);
    return marked(customer ? Response.json({ customer }) : Response.json({}, { status: 404 }));
  });
  return { writes, reads, people, behavior };
}

void test("a silent 200 needs another attempt and a verified stop keeps the original choices", async (t) => {
  const { writes, behavior, reads, people } = provider(t);
  behavior.ignore = true;
  const result = await unsubscribe(db, contact, null);
  assert.ok(result.proof);
  const [row] = await rows();
  assert.ok(row);
  assert.equal(await deliverRefusal(db, { refusalId: row.id }), "unconfirmed");
  assert.equal(reads.at(-1), JSON.stringify({ person: { id: "profile-A", by: "cio" } }));
  behavior.ignore = false;
  assert.equal(await deliverRefusal(db, { refusalId: row.id }), "delivered");
  assert.equal(people[0]?.attributes.cio_subscription_preferences, "");
  assert.equal(await deliverRefusal(db, { refusalId: row.id }), "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-A"]);
  const [saved] = await pool.query(
    "SELECT cioId,choices,refusalId FROM egghead_MarketingSavedChoice",
  );
  assert.deepEqual(saved, [
    { cioId: "profile-A", choices: { topics: { topic_5: false } }, refusalId: row.id },
  ]);
});

const snapshots = () => db.select().from(marketingSavedChoice);
const job = (index = 0) =>
  z
    .object({ data: z.object({ refusalId: z.uuid(), lookup: z.string().optional() }) })
    .parse(jobs[index]).data;
const visit = async () => {
  await unsubscribe(db, contact, null);
  return job();
};
const sendReport = async (data: unknown, age = 0) => {
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  const report = parseReport(
    Buffer.from(
      JSON.stringify({ event_id: "report", data, timestamp: Math.floor(Date.now() / 1000) - age }),
    ),
  );
  return saveReport(db, report);
};

void test("off and read-only hosts need neither the relay nor a choices table", async (t) => {
  const { reads } = provider(t);
  const work = await visit();
  delete process.env["EGGHEAD_MARKETING_DELIVERY"];
  delete process.env["VERCEL_OIDC_TOKEN"];
  await pool.query("RENAME TABLE egghead_MarketingSavedChoice TO paused");
  try {
    await unsubscribe(db, contact, null);
    assert.equal(jobs.length, 1);
    assert.equal(await deliverRefusal(db, work), "inactive");
    process.env["EGGHEAD_MARKETING_DELIVERY"] = "true";
    process.env["EGGHEAD_RUNTIME"] = "beta";
    assert.equal(await deliverRefusal(db, work), "inactive");
    assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, []);
    assert.deepEqual(reads, []);
  } finally {
    await pool.query("RENAME TABLE paused TO egghead_MarketingSavedChoice");
  }
});

for (const [reason, settings] of Object.entries({
  channel: { channels: { email: "false" }, topics: { topic_7: true } },
  topics: { topics: { topic_5: false, topic_6: "false" } },
  explicit: {
    topics: { topic_5: false, topic_6: false, topic_7: false, topic_8: "false", topic_9: false },
  },
})) {
  void test("the page saves a " + reason + " stop and applies the global mark", async (t) => {
    const { writes } = provider(t, [profile("profile-A", contact, email, settings)]);
    assert.equal(await deliverRefusal(db, await visit()), "delivered");
    assert.deepEqual(writes, ["profile-A"]);
    assert.deepEqual((await snapshots())[0]?.choices, settings);
  });
  void test("a reported " + reason + " stop preserves the choices without a write", async (t) => {
    const { writes, people } = provider(t, [profile("profile-A", contact, email, settings)]);
    const start = JSON.stringify(people);
    await sendReport({ recipient: email, customer_id: contact });
    assert.equal(await deliverRefusal(db, job()), "delivered");
    assert.deepEqual(writes, []);
    assert.equal(JSON.stringify(people), start);
    assert.deepEqual(await snapshots(), []);
  });
}
void test("explicit opt-in elsewhere needs a mark and the choices are saved first", async (t) => {
  const settings = {
    topics: { topic_5: false, topic_6: false, topic_8: "true" },
    channels: { email: true, push: false },
  };
  const { behavior, writes } = provider(t, [profile("profile-A", contact, email, settings)]);
  const work = await visit();
  behavior.onWrite = async () => {
    const [saved] = await snapshots();
    assert.equal(saved?.refusalId, work.refusalId);
    assert.deepEqual(saved?.choices, settings);
  };
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
});
void test("the last read before writing can reveal a new channel stop", async (t) => {
  const { behavior, writes, people } = provider(t);
  behavior.onRead = async (id) => {
    if (id === "profile-A" && people[0])
      people[0].attributes.cio_subscription_preferences = '{"channels":{"email":false}}';
  };
  await sendReport({ recipient: email, customer_id: contact });
  assert.equal(await deliverRefusal(db, job()), "delivered");
  assert.deepEqual(writes, []);
});
void test("only a visit or report can record the profile, and a forwarded click never links an account", async (t) => {
  const other = "other@example.invalid";
  await pool.execute("INSERT INTO egghead_User VALUES ('reader',?,'2021-01-01')", [other]);
  const { writes } = provider(t, [profile(), profile("profile-B", "other", other)]);
  await saveMarketingOptOut(db, {
    source: "import",
    eventId: "load",
    contactGuids: [contact],
    refusedAt: new Date(0),
  });
  const [loaded] = await rows();
  assert.ok(loaded);
  assert.equal(await deliverRefusal(db, { refusalId: loaded.id }), "ended");
  await unsubscribe(db, contact, "reader");
  assert.equal(jobs.length, 2);
  await mapInOrder([job(), job(1)], async (work) =>
    assert.equal(await deliverRefusal(db, work), "delivered"),
  );
  const all = await rows();
  assert.deepEqual(
    all.filter((r) => r.eventKey === loaded.eventKey),
    [loaded],
  );
  const click = all.find((r) => r.source === "mail-page" && r.kind === "contact");
  assert.ok(click);
  assert.deepEqual(
    all
      .filter((r) => r.eventKey === click.eventKey)
      .map((r) => r.identifier)
      .toSorted(),
    ["profile-A", contact].toSorted(),
  );
  const reader = all.find((r) => r.kind === "user" && r.identifier === "reader");
  assert.ok(reader);
  assert.ok(
    all.some(
      (r) => r.eventKey === reader.eventKey && r.kind === "cio" && r.identifier === "profile-B",
    ),
  );
  assert.deepEqual(writes.toSorted(), ["profile-A", "profile-B"]);
  assert.doesNotMatch(JSON.stringify(jobs), /@|co_|profile-|reader/);
});
void test("a missing contact never borrows the signed-in reader's profile", async (t) => {
  const { writes } = provider(t, [profile("own", "other")]);
  await unsubscribe(db, contact, "member");
  const click = (await rows()).find((r) => r.kind === "contact");
  assert.ok(click);
  assert.equal(await deliverRefusal(db, { refusalId: click.id }), "missing-contact");
  assert.deepEqual(writes, []);
  assert.ok((await rows()).some((r) => r.id === click.id && !r.endedAt));
});
void test("address-only reports verify every match before using profile numbers, and can be retried by row", async (t) => {
  const { writes, people } = provider(t, [
    profile(),
    profile("profile-B", "other"),
    profile("stranger", "third", "other@example.invalid"),
  ]);
  assert.equal(await sendReport({ recipient: email }), "saved");
  const work = job();
  assert.ok(work.lookup);
  assert.doesNotMatch(JSON.stringify(jobs), /@|co_|profile-|member/);
  assert.equal(await deliverRefusal(db, { refusalId: work.refusalId }), "missing-address");
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-B"]);
  assert.equal(people[2]?.unsubscribed, false);
  assert.deepEqual(
    (await rows())
      .filter((r) => r.kind === "cio")
      .map((r) => r.identifier)
      .toSorted(),
    writes,
  );
  assert.equal(await deliverRefusal(db, { refusalId: work.refusalId }), "delivered");
  assert.equal(writes.length, 2);
});

void test("an address-only job must be accepted before acknowledgment and can retry on an open replay", async (t) => {
  const { writes } = provider(t);
  const event = parseReport(
    Buffer.from(
      JSON.stringify({
        event_id: "only-address",
        data: { recipient: email },
        timestamp: Math.floor(Date.now() / 1000),
      }),
    ),
  );
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] = "true";
  const log = t.mock.method(console, "error", () => {});
  const failed = t.mock.method(inngest, "send", async () => ({ ids: [] }));
  const deferred: Promise<void>[] = [];
  const receive = () =>
    saveReport(db, event, undefined, {
      afterCommit: (work) => {
        deferred.push(work);
      },
    });
  await assert.rejects(receive());
  const [saved] = await rows();
  assert.ok(saved);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(deferred.length, 0);
  assert.deepEqual((await recoveryPage(db, Date.now(), false)).ids, []);
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, []);
  failed.mock.restore();
  assert.equal(await receive(), "replay");
  assert.equal(job().refusalId, saved.id);
  assert.ok(job().lookup);
  assert.equal(deferred.length, 0);
  assert.equal(await deliverRefusal(db, job()), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
  assert.equal(await receive(), "replay");
  assert.equal(jobs.length, 1);
});
void test("an address replay cannot send a different, blocked or ended address", async () => {
  assert.equal(await sendReport({ recipient: email }), "saved");
  jobs.length = 0;
  assert.equal(await sendReport({ recipient: "different@example.invalid" }), "replay");
  await pool.execute("INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'fixture')", [
    await suppressionHmac(email, block),
  ]);
  assert.equal(await sendReport({ recipient: email }), "blocked");
  assert.equal(await sendReport({ recipient: email, customer_id: contact }), "blocked");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await pool.query("UPDATE egghead_MarketingOptOut SET endedAt=NOW() WHERE kind='address'");
  assert.equal(await sendReport({ recipient: email }), "replay");
  assert.equal(jobs.length, 0);
});
async function releaseAddress() {
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='release' WHERE kind='address'",
  );
}

void test("a later release supersedes only the old mailbox", async (t) => {
  const { reads, writes } = provider(t, [profile("other", "other")]);
  await unsubscribe(db, "another", "member");
  await releaseAddress();
  jobs.length = 0;
  assert.equal(await sendReport({ recipient: email }, 60), "superseded");
  assert.equal(jobs.length, 0);
  assert.equal(await sendReport({ recipient: email, customer_id: contact }, 60), "saved");
  assert.equal(job().lookup, undefined);
  assert.equal(await deliverRefusal(db, job()), "missing-contact");
  assert.deepEqual(writes, []);
  assert.ok(reads.every((call) => !call.includes("find")));
});

void test("a release during contact lookup stops the fallback search", async (t) => {
  const { reads, writes, behavior } = provider(t, [profile("other", "other")]);
  await sendReport({ recipient: email, customer_id: contact }, 60);
  behavior.onRead = releaseAddress;
  const work = job();
  assert.equal(await deliverRefusal(db, work), "changed");
  assert.equal(await deliverRefusal(db, work), "missing-contact");
  assert.ok(reads.every((call) => !call.includes("find")));
  assert.deepEqual(writes, []);
});

void test("a late contact refusal never links the released mailbox again", async (t) => {
  const { writes } = provider(t);
  await unsubscribe(db, "another", "member");
  await releaseAddress();
  jobs.length = 0;
  assert.equal(await sendReport({ recipient: email, customer_id: contact }, 60), "saved");
  assert.equal(await deliverRefusal(db, job()), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
  const added = (await rows()).filter((r) => r.source === "customerio-link");
  assert.deepEqual(
    added.map((r) => r.kind),
    ["cio"],
  );
});

void test("an accepted report never searches the released address on retry or recovery", async (t) => {
  const { reads, writes } = provider(t, [profile("other", "other")]);
  await sendReport({ recipient: email, customer_id: contact }, 60);
  const queued = job();
  assert.ok(queued.lookup);
  await releaseAddress();
  const active = (await rows()).find((r) => r.kind === "contact");
  assert.ok(active);
  const old = (await rows()).find((r) => r.kind === "address");
  assert.ok(old);
  assert.equal(await deliverRefusal(db, queued), "missing-contact");
  assert.equal(await deliverRefusal(db, { refusalId: old.id }), "missing-contact");
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, [active.id]);
  assert.ok(reads.every((call) => !call.includes("find")));
  assert.deepEqual(writes, []);
  jobs.length = 0;
  assert.equal(await sendReport({ recipient: email, customer_id: contact }, 60), "replay");
  assert.equal(jobs.length, 0);
});

void test("a released report can mark the exact contact without adding the old mailbox or its owner", async (t) => {
  const { reads, writes } = provider(t);
  await sendReport({ recipient: email, customer_id: contact }, 60);
  await releaseAddress();
  const old = (await rows()).find((r) => r.kind === "address");
  assert.ok(old);
  assert.equal(await deliverRefusal(db, { refusalId: old.id }), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
  assert.ok(reads.every((call) => !call.includes("find")));
  const remaining = await rows();
  assert.deepEqual(
    remaining
      .filter((r) => !r.endedAt)
      .map((r) => r.kind)
      .toSorted(),
    ["cio", "contact"],
  );
  const active = remaining.find((r) => r.kind === "contact");
  assert.ok(active && (await delivered(active.id)));
  assert.equal(await delivered(old.id), null);
});

void test("Yesterday’s report survives a lost job", async (t) => {
  const { writes } = provider(t);
  assert.equal(
    await sendReport({ recipient: email, customer_id: contact, cio_id: "profile-A" }, 86400),
    "saved",
  );
  const id = job().refusalId;
  jobs.length = 0;
  const now = Date.now();
  assert.deepEqual((await recoveryPage(db, now, false)).ids, []);
  const scan = async () => {
    const { ids } = await recoveryPage(db, now, true);
    assert.deepEqual(ids, [id]);
    assert.equal(await deliverRefusal(db, { refusalId: id }), "delivered");
  };
  await scan();
  const first = await rows();
  assert.equal(first.filter((r) => r.kind === "user" && r.source === "customerio-link").length, 1);
  assert.deepEqual((await recoveryPage(db, now, true)).ids, []);
  assert.deepEqual(await rows(), first);
  assert.deepEqual(writes, ["profile-A"]);
  await pool.query("UPDATE egghead_MarketingOptOut SET endedAt=NOW() WHERE kind<>'key'");
  assert.deepEqual((await recoveryPage(db, now, true)).ids, []);
  assert.equal(await deliverRefusal(db, { refusalId: id }), "ended");
});
void test("conflicting reports never deliver or link", async (t) => {
  const { reads } = provider(t);
  assert.equal(
    await sendReport({
      recipient: email,
      email_address: "other@example.invalid",
      customer_id: contact,
    }),
    "conflict",
  );
  assert.equal(jobs.length, 0);
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, []);
  const [row] = await rows();
  assert.ok(row);
  assert.equal(await deliverRefusal(db, { refusalId: row.id }), "ended");
  assert.deepEqual(reads, []);
});

void test("a report naming a deleted address saves nothing and sends no job", async (t) => {
  const { reads, writes } = provider(t);
  await pool.execute("INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'fixture')", [
    await suppressionHmac(email, block),
  ]);
  assert.equal(await sendReport({ recipient: email, customer_id: contact }), "blocked");
  assert.deepEqual(await rows(), []);
  assert.deepEqual(jobs, []);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});

void test("an account lift keeps a refusal without sending the address or opening delivery", async (t) => {
  const { writes } = provider(t);
  await pool.execute(
    `INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt,liftedSource)
     VALUES (?,'fixture',NOW(3),'self sign-in')`,
    [await suppressionHmac(email, block)],
  );
  assert.equal(
    await sendReport({ recipient: email, customer_id: contact, cio_id: "profile-A" }),
    "saved",
  );
  assert.deepEqual((await rows()).map((row) => row.kind).toSorted(), ["cio", "contact"]);
  assert.equal(job().lookup, undefined);
  assert.equal(await deliverRefusal(db, job()), "blocked");
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshots(), []);
});

void test("a signed-in page stop after a lift needs review even after a manual mark", async (t) => {
  const person = profile();
  const { writes } = provider(t, [person]);
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt) VALUES (?,'fixture',NOW(3))",
    [await suppressionHmac(email, block)],
  );
  await unsubscribe(db, contact, "member");
  const saved = await rows();
  assert.deepEqual(saved.map((r) => r.kind).toSorted(), ["contact", "user"]);
  const log = t.mock.method(console, "error", () => {});
  await mapInOrder(saved, async (row) => {
    const reason = row.kind === "user" ? "identity" : "blocked";
    const run = await runDeliveryJob({ refusalId: row.id }, async () => {});
    assert.equal(run.result, reason);
  });
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    saved.map((row) => [
      "marketing_delivery count=1 alert=marketing-delivery-" +
        (row.kind === "user" ? "identity" : "blocked") +
        " row=" +
        row.id,
    ]),
  );
  assert.equal(person.unsubscribed, false);
  person.unsubscribed = true;
  const day = 86400000;
  const retry = await recoveryPage(db, Date.now() + 6 * day, true);
  assert.deepEqual(retry.ids.toSorted(), saved.map((row) => row.id).toSorted());
  await mapInOrder(saved, async (row) => {
    assert.equal(
      await deliverRefusal(db, { refusalId: row.id }),
      row.kind === "user" ? "identity" : "blocked",
    );
  });
  assert.deepEqual((await recoveryPage(db, Date.now() + 8 * day, true)).ids, []);
  assert.deepEqual(writes, []);
});

void test("a contact alone still checks for a deleted address at delivery", async (t) => {
  const { reads, writes } = provider(t);
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt) VALUES (?,'fixture',NOW())",
    [await suppressionHmac(email, block)],
  );
  assert.equal(await sendReport({ customer_id: contact }), "saved");
  const [row] = await rows();
  assert.ok(row);
  assert.deepEqual(jobs, [{ name: "egghead/marketing.deliver", data: { refusalId: row.id } }]);
  assert.equal(await deliverRefusal(db, job()), "blocked");
  assert.ok(reads.every((call) => !call.includes("find")));
  assert.deepEqual(writes, []);
});

void test("a contact copy and a provider row cannot replace a page press", async () => {
  const row = { kind: "contact" as const, identifier: contact, refusedAt: new Date() };
  await db.insert(stops).values([
    { ...row, id: "copy", eventKey: "copy-event", source: "mail-page", originalId: "old" },
    { ...row, id: "report", eventKey: "report-event", source: "customerio-webhook" },
  ]);
  await unsubscribe(db, contact, null);
  const fresh = (await rows()).filter((r) => r.source === "mail-page" && !r.originalId);
  assert.equal(fresh.length, 1);
  assert.deepEqual(jobs, [
    { name: "egghead/marketing.deliver", data: { refusalId: fresh[0]?.id } },
  ]);
});

void test("a temporary snapshot failure keeps the settings until the next attempt", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  await pool.query(
    "CREATE TRIGGER temporary_failure BEFORE INSERT ON egghead_MarketingSavedChoice FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private'",
  );
  try {
    assert.equal(await deliverRefusal(db, work), "unconfirmed");
    assert.deepEqual(writes, []);
  } finally {
    await pool.query("DROP TRIGGER temporary_failure");
  }
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.equal((await snapshots())[0]?.refusalId, work.refusalId);
  assert.deepEqual(writes, ["profile-A"]);
  assert.equal(log.mock.callCount(), 0);
});

void test("a snapshot failure cannot prevent the stop and reveals only a local row", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  await pool.query(
    "CREATE TRIGGER fail_snapshot BEFORE INSERT ON egghead_MarketingSavedChoice FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private'",
  );
  try {
    const first: number[] = [];
    const run = await runDeliveryJob(work, async () => {
      first.push(writes.length, log.mock.callCount());
    });
    assert.deepEqual(first, [0, 0]);
    assert.equal(run.result, "delivered");
    assert.deepEqual(writes, ["profile-A"]);
    assert.deepEqual(await snapshots(), []);
    assert.deepEqual(
      log.mock.calls.map((c) => c.arguments),
      [["marketing_delivery count=1 alert=marketing-delivery-choices row=" + work.refusalId]],
    );
  } finally {
    await pool.query("DROP TRIGGER fail_snapshot");
  }
});

void test("an existing choice keeps its first pointer and the second event also records the profile", async (t) => {
  const { people } = provider(t);
  const first = await visit();
  assert.equal(await deliverRefusal(db, first), "delivered");
  const saved = await snapshots();
  assert.equal(saved[0]?.refusalId, first.refusalId);
  assert.ok(people[0]);
  people[0].unsubscribed = false;
  people[0].attributes.cio_subscription_preferences = '{"topics":{"topic_6":false}}';
  await unsubscribe(db, contact, null);
  const second = [job(1), job(2)].find((work) => work.refusalId !== first.refusalId);
  assert.ok(second);
  assert.equal(await deliverRefusal(db, second), "delivered");
  assert.deepEqual(await snapshots(), saved);
  assert.equal(
    new Set(
      (await rows())
        .filter((r) => r.kind === "cio" && r.identifier === "profile-A")
        .map((r) => r.eventKey),
    ).size,
    2,
  );
});

for (const reason of ["missing", "changed-email", "changed-contact", "changed-profile"]) {
  void test(
    "readback refuses " + reason + " and never tries a different destination",
    async (t) => {
      const { people, writes, behavior } = provider(t);
      behavior.gone = reason === "missing";
      behavior.onWrite = async () => {
        const person = people[0];
        assert.ok(person);
        if (reason === "changed-email") person.identifiers.email = "different@example.invalid";
        if (reason === "changed-contact") person.identifiers.id = "different";
        if (reason === "changed-profile") person.identifiers.cio_id = "different";
      };
      assert.equal(await deliverRefusal(db, await visit()), "unconfirmed");
      assert.deepEqual(writes, ["profile-A"]);
    },
  );
}
void test("a deletion block prevents any mark or link, even with an exact page contact", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const hash = await suppressionHmac(email, block);
  await pool.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source,liftedAt) VALUES (?,'fixture',NOW())",
    [hash],
  );
  assert.equal(await deliverRefusal(db, work), "blocked");
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshots(), []);
  assert.equal((await rows()).length, 1);
});

const today = "today@example.invalid";
async function move(user: string, from: string, to: string) {
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange VALUES (UUID(),?,?,?,'done',DATE_ADD(NOW(3),INTERVAL 1 SECOND))",
    [user, await suppressionHmac(from, block), await suppressionHmac(to, block)],
  );
}
void test("releasing the old address leaves the pending member stop on the new one", async (t) => {
  const { reads, writes } = provider(t, [profile("current", "current-contact", today), profile()]);
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  assert.ok(member);
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  await move("member", email, today);
  await pool.query("UPDATE egghead_MemberEmailChange SET state='released'");
  await releaseAddress();
  assert.equal(await deliverRefusal(db, { refusalId: member.id }), "delivered");
  assert.deepEqual(writes, ["current"]);
  assert.ok(await delivered(member.id));
  assert.ok(!reads.includes(JSON.stringify({ find: email })));
  assert.ok((await rows()).find((r) => r.kind === "address")?.endedAt);
});

void test("no result at a new address cannot confirm a stop at the old one", async (t) => {
  const { writes } = provider(t);
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  assert.ok(member);
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  await move("member", email, today);
  const log = t.mock.method(console, "error", () => {});
  const run = await runDeliveryJob({ refusalId: member.id }, async () => {});
  assert.equal(run.result, "missing-profile");
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_delivery count=1 alert=marketing-delivery-missing-profile row=" + member.id]],
  );
  assert.equal(await delivered(member.id), null);
  assert.deepEqual(writes, []);
});

void test("an exact page contact survives a move without acquiring the account", async (t) => {
  const { writes } = provider(t, [profile("current", contact, today)]);
  const work = await visit();
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  await move("member", email, today);
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.deepEqual(writes, ["current"]);
  assert.deepEqual((await rows()).map((r) => r.kind).toSorted(), ["cio", "contact"]);
});

for (const route of ["back", "another owner", "newer move"]) {
  void test(
    "a return to the original address must be the member's latest change: " + route,
    async (t) => {
      const { writes } = provider(t);
      await unsubscribe(db, contact, "member");
      const member = (await rows()).find((r) => r.kind === "user");
      assert.ok(member);
      await move("member", email, today);
      await pool.query("UPDATE egghead_MemberEmailChange SET state='undone'");
      await move(route === "another owner" ? "other" : "member", today, email);
      await pool.query(
        "UPDATE egghead_MemberEmailChange SET state='moved_back',createdAt=DATE_ADD(createdAt,INTERVAL 1 SECOND) WHERE state='done'",
      );
      if (route === "newer move")
        await pool.query(
          "UPDATE egghead_MemberEmailChange SET createdAt=DATE_ADD(createdAt,INTERVAL 3 SECOND) WHERE state='undone'",
        );
      assert.equal(
        await deliverRefusal(db, { refusalId: member.id }),
        route === "back" ? "delivered" : "identity",
      );
      assert.deepEqual(writes, route === "back" ? ["profile-A"] : []);
    },
  );
}

void test("a third press after a move makes one original event for today's address", async (t) => {
  const { writes } = provider(t, [profile("current", "recipient", today)]);
  await unsubscribe(db, contact, "member");
  await unsubscribe(db, contact, "member");
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  jobs.length = 0;
  await unsubscribe(db, contact, "member");
  const hash = await suppressionHmac(today, key);
  const changed = (await rows()).find(
    (r) => r.kind === "address" && r.identifier === hash && !r.originalId,
  );
  assert.ok(changed);
  const member = (await rows()).find((r) => r.eventKey === changed.eventKey && r.kind === "user");
  assert.ok(member && jobs.some((_, i) => job(i).refusalId === member.id));
  assert.equal(await deliverRefusal(db, { refusalId: member.id }), "delivered");
  assert.deepEqual(writes, ["current"]);
  await unsubscribe(db, contact, "member");
  assert.equal((await rows()).filter((r) => r.kind === "user").length, 3);
});

for (const route of ["same", "twice", "unrecorded", "stranger", "other owner", "wrong profile"]) {
  void test("delivery of a member press after an address change: " + route, async (t) => {
    const { writes, behavior, people } = provider(t, [
      profile("current", "profile-contact", today),
      profile("previous", "former", email),
    ]);
    await unsubscribe(db, contact, "member");
    const member = (await rows()).find((r) => r.kind === "user");
    assert.ok(member);
    await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
    await pool.execute("INSERT INTO egghead_User VALUES ('next',?,'2021-01-01')", [email]);
    if (route === "twice") {
      await move("member", email, "between@example.invalid");
      await move("member", "between@example.invalid", today);
    } else if (route !== "unrecorded")
      await move(route === "stranger" ? "next" : "member", email, today);
    if (route === "other owner")
      await saveMarketingOptOut(db, {
        source: "operator-link",
        eventId: "other",
        refusedAt: new Date(),
        userId: "next",
        contactGuids: ["profile-contact"],
      });
    if (route === "wrong profile")
      behavior.onRead = async () => {
        if (people[0]) people[0].identifiers.email = email;
      };
    const safe = route === "same" || route === "twice";
    assert.equal(
      await deliverRefusal(db, { refusalId: member.id }),
      safe ? "delivered" : "identity",
    );
    assert.deepEqual(writes, safe ? ["current"] : []);
    assert.deepEqual(
      (await rows()).filter((r) => r.kind === "address").map((r) => r.identifier),
      [await suppressionHmac(email, key)],
    );
    assert.equal(people[1]?.unsubscribed, false);
  });
}

void test("a mail link still stops its exact profile after the earlier member has moved", async (t) => {
  const { people, writes } = provider(t);
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  assert.ok(member && people[0]);
  assert.equal(await deliverRefusal(db, { refusalId: member.id }), "delivered");
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='click' WHERE kind<>'key'",
  );
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  await move("member", email, today);
  people[0].unsubscribed = false;
  jobs.length = 0;
  assert.equal(await deliverRefusal(db, await visit()), "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-A"]);
  const open = (await rows()).filter((r) => !r.endedAt);
  assert.deepEqual(open.map((r) => r.kind).toSorted(), ["cio", "contact"]);
  assert.equal((await snapshots())[0]?.refusalId, member.id);
});

void test("a member event cannot take a profile linked through another member's page press", async (t) => {
  const { writes } = provider(t);
  const prior = { eventKey: "earlier-page", refusedAt: new Date(0), endedAt: new Date(1) };
  await db.insert(stops).values([
    { ...prior, id: "member", source: "mail-page", kind: "user", identifier: "other" },
    {
      ...prior,
      id: "address",
      source: "mail-page",
      kind: "address",
      identifier: await suppressionHmac(today, key),
    },
    { ...prior, id: "link", source: "customerio-link", kind: "cio", identifier: "profile-A" },
  ]);
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user" && !r.endedAt);
  assert.ok(member);
  assert.equal(await deliverRefusal(db, { refusalId: member.id }), "identity");
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshots(), []);
});

for (const owner of ["member", "different", "unknown"]) {
  void test(
    "a report with a prior provider link to an old address requires the same locked owner: " +
      owner,
    async (t) => {
      const { writes } = provider(t);
      const common = {
        source: "customerio-link",
        eventKey: "prior",
        refusedAt: new Date(0),
        endedAt: new Date(1),
      };
      await db.insert(stops).values([
        { ...common, id: "link", kind: "cio", identifier: "profile-A" },
        { ...common, id: "mail", kind: "address", identifier: await suppressionHmac(today, key) },
      ]);
      if (owner !== "unknown")
        await db
          .insert(stops)
          .values({ ...common, id: "account", kind: "user", identifier: owner });
      assert.equal(await sendReport({ recipient: email, customer_id: contact }), "saved");
      assert.equal(await deliverRefusal(db, job()), owner === "member" ? "delivered" : "identity");
      assert.deepEqual(writes, owner === "member" ? ["profile-A"] : []);
    },
  );
}

for (const identity of ["contact", "profile", "address"]) {
  void test("signup after a refusal does not link the later member: " + identity, async (t) => {
    const { writes } = provider(t);
    const report =
      identity === "contact"
        ? { customer_id: contact }
        : identity === "profile"
          ? { cio_id: "profile-A" }
          : { recipient: email };
    await sendReport(report, 60);
    await pool.query("UPDATE egghead_User SET createdAt=NOW(3)");
    const exact = identity !== "address";
    assert.equal(await deliverRefusal(db, job()), exact ? "delivered" : "identity");
    assert.deepEqual(writes, exact ? ["profile-A"] : []);
    assert.ok((await rows()).every((r) => r.kind !== "user" && (!exact || r.kind !== "address")));
  });
}

void test("a later move on a report needs its sealed original address and the member's own move", async (t) => {
  const { writes, people } = provider(t);
  await sendReport({ recipient: email, customer_id: contact });
  const work = job();
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.ok(people[0]);
  people[0].identifiers.email = today;
  people[0].unsubscribed = false;
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='member'", [today]);
  await move("member", "different@example.invalid", today);
  assert.equal(await deliverRefusal(db, work), "identity");
  await pool.query("DELETE FROM egghead_MemberEmailChange");
  await move("member", email, today);
  assert.equal(await deliverRefusal(db, { refusalId: work.refusalId }), "identity");
  assert.equal(await deliverRefusal(db, work), "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-A"]);
  assert.equal((await rows()).filter((r) => r.kind === "address").length, 1);
});

async function waitForLock(observer: mysql.PoolConnection, waiter: mysql.PoolConnection) {
  const until = Date.now() + 5000;
  async function observe(): Promise<void> {
    const [waiting] = await observer.execute(
      "SELECT 1 FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=? AND trx_state='LOCK WAIT'",
      [waiter.threadId],
    );
    if (Array.isArray(waiting) && waiting.length) return;
    if (Date.now() > until) assert.fail("Expected competing lock");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return observe();
  }
  await observe();
}
void test("the writer sees a deletion block added while it waits for the refusal", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const holder = await pool.getConnection();
  const writer = await pool.getConnection();
  try {
    await holder.beginTransaction();
    await holder.execute("SELECT id FROM egghead_MarketingOptOut WHERE id=? FOR UPDATE", [
      work.refusalId,
    ]);
    const saving = deliverRefusal(drizzle(writer), work);
    await waitForLock(holder, writer);
    await holder.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'fixture')",
      [await suppressionHmac(email, block)],
    );
    await holder.commit();
    assert.equal(await saving, "blocked");
    assert.deepEqual(writes, []);
    assert.deepEqual(await snapshots(), []);
  } finally {
    holder.destroy();
    writer.destroy();
  }
});

for (const kept of [true, false]) {
  void test(
    kept
      ? "an address detached during erasure cannot reuse its old lookup"
      : "a queued save waits for erasure and cannot put choices back",
    async (t) => {
      const { writes } = provider(t);
      await sendReport({ recipient: email });
      const work = job();
      const holder = await pool.getConnection();
      const writer = await pool.getConnection();
      try {
        await holder.beginTransaction();
        await holder.execute(
          kept
            ? "UPDATE egghead_MarketingOptOut SET eventKey='detached',originalId=NULL WHERE id=?"
            : "DELETE FROM egghead_MarketingOptOut WHERE id=?",
          [work.refusalId],
        );
        const saving = deliverRefusal(drizzle(writer), work);
        await waitForLock(holder, writer);
        await holder.commit();
        assert.equal(await saving, kept ? "changed" : "ended");
        assert.equal(await deliverRefusal(db, work), kept ? "missing-address" : "ended");
        assert.deepEqual(writes, []);
        assert.deepEqual(await snapshots(), []);
      } finally {
        holder.destroy();
        writer.destroy();
      }
    },
  );
}
void test("erasure waits for a saving writer and removes the saved choice before its retry", async (t) => {
  const { behavior } = provider(t);
  const work = await visit();
  const writer = await pool.getConnection();
  const eraser = await pool.getConnection();
  const observer = await pool.getConnection();
  try {
    await observer.beginTransaction();
    await observer.query("SELECT * FROM egghead_MarketingSavedChoice FOR UPDATE");
    const saving = deliverRefusal(drizzle(writer), work);
    await waitForLock(observer, writer);
    await eraser.beginTransaction();
    const locked = eraser.execute("SELECT id FROM egghead_MarketingOptOut WHERE id=? FOR UPDATE", [
      work.refusalId,
    ]);
    await waitForLock(observer, eraser);
    const removed = locked.then(async () => {
      await eraser.execute("DELETE FROM egghead_MarketingSavedChoice WHERE refusalId=?", [
        work.refusalId,
      ]);
      await eraser.query("DELETE FROM egghead_MarketingOptOut WHERE kind<>'key'");
      return eraser.commit();
    });
    behavior.onWrite = async () => removed;
    await observer.commit();
    assert.equal(await saving, "ended-after-mark");
    await removed;
    assert.equal(await deliverRefusal(db, work), "ended");
    assert.deepEqual(await snapshots(), []);
  } finally {
    writer.destroy();
    eraser.destroy();
    observer.destroy();
  }
});
void test("recovery walks equal timestamps once and includes only original open events", async () => {
  const refusedAt = new Date(Date.now() - 1000);
  const events = Array.from({ length: 101 }, (_, i) => ({
    id: "visit-" + i,
    eventKey: "click-" + i,
    source: "mail-page",
    kind: "contact" as const,
    identifier: contact,
    refusedAt,
  }));
  await db.insert(stops).values(events);
  const first = await recoveryPage(db, Date.now(), false);
  assert.ok(first.next);
  const next = await recoveryPage(db, Date.now(), false, first.next);
  assert.equal(next.next, null);
  assert.deepEqual(
    [...first.ids, ...next.ids],
    events.map((e) => e.id).toSorted((a, b) => (a < b ? -1 : 1)),
  );
});

void test("the real job retries silent successes and raises one alarm by row", async (t) => {
  const { behavior, writes } = provider(t);
  behavior.ignore = true;
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  const run = await runDeliveryJob(work, async () => {});
  assert.equal(run.result, "unconfirmed");
  assert.deepEqual(writes, Array(4).fill("profile-A"));
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_delivery count=1 alert=marketing-delivery-unconfirmed row=" + work.refusalId]],
  );
});
void test("a verified retry after a lost update never replaces the snapshot", async (t) => {
  const { behavior, writes, people } = provider(t);
  behavior.ignore = true;
  const work = await visit();
  const run = await runDeliveryJob(work, async () => {
    behavior.ignore = false;
    assert.ok(people[0]);
    people[0].attributes.cio_subscription_preferences = "";
  });
  assert.equal(run.result, "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-A"]);
  assert.deepEqual((await snapshots())[0]?.choices, { topics: { topic_5: false } });
});
void test("an end between an unconfirmed mark and a retry raises one alert without another mark", async (t) => {
  const { behavior, writes } = provider(t);
  behavior.ignore = true;
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  const run = await runDeliveryJob(work, async () => {
    await pool.execute("UPDATE egghead_MarketingOptOut SET endedAt=NOW() WHERE id=?", [
      work.refusalId,
    ]);
  });
  assert.equal(run.result, "ended-after-mark");
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [
      [
        "marketing_delivery count=1 alert=marketing-delivery-ended-after-mark row=" +
          work.refusalId,
      ],
    ],
  );
  assert.deepEqual(writes, ["profile-A"]);
});

void test("a report naming its own profile still alerts on an end before a retry", async (t) => {
  const { behavior, writes } = provider(t);
  await sendReport({ recipient: email, cio_id: "profile-A" });
  const work = job();
  const log = t.mock.method(console, "error", () => {});
  behavior.onWrite = async () => {
    behavior.onRead = async () => {
      throw new Error("unavailable");
    };
  };
  const run = await runDeliveryJob(work, async () => {
    await pool.execute(
      "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='click' WHERE id=?",
      [work.refusalId],
    );
  });
  assert.deepEqual(
    (await rows()).filter((r) => r.kind === "cio").map((r) => r.source),
    ["customerio-webhook"],
  );
  assert.equal(run.result, "ended-after-mark");
  assert.deepEqual(writes, ["profile-A"]);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [
      [
        "marketing_delivery count=1 alert=marketing-delivery-ended-after-mark row=" +
          work.refusalId,
      ],
    ],
  );
});

void test("an end between two profiles cannot hide the first mark", async (t) => {
  const { behavior, writes } = provider(t, [profile(), profile("profile-B", "second")]);
  await sendReport({ recipient: email });
  const work = job();
  const log = t.mock.method(console, "error", () => {});
  behavior.onRead = async (id) => {
    if (id === "profile-B")
      await pool.execute(
        "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='click' WHERE id=?",
        [work.refusalId],
      );
  };
  assert.equal(await deliverRefusal(db, work), "ended-after-mark");
  assert.deepEqual(writes, ["profile-A"]);
  assert.equal(await delivered(work.refusalId), null);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [
      [
        "marketing_delivery count=1 alert=marketing-delivery-ended-after-mark row=" +
          work.refusalId,
      ],
    ],
  );
});

void test("a normal end after completion and an end before preparation stay quiet", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  await unsubscribe(db, "another", null);
  const untouched = job(1);
  assert.equal(await deliverRefusal(db, work), "delivered");
  const log = t.mock.method(console, "error", () => {});
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='click' WHERE kind='contact'",
  );
  assert.equal(await deliverRefusal(db, work), "ended");
  assert.equal(await deliverRefusal(db, untouched), "ended");
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(writes, ["profile-A"]);
});

void test("an end during a provider update raises an immediate alert that an ended retry cannot hide", async (t) => {
  const { behavior, writes } = provider(t);
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  let slept = false;
  behavior.onWrite = async () => {
    await pool.execute(
      "UPDATE egghead_MarketingOptOut SET endedAt=NOW(3),endReason='click' WHERE id=?",
      [work.refusalId],
    );
  };
  const run = await runDeliveryJob(work, async () => {
    slept = true;
  });
  assert.equal(run.result, "ended-after-mark");
  assert.equal(slept, false);
  assert.equal(await delivered(work.refusalId), null);
  assert.equal(await deliverRefusal(db, work), "ended-after-mark");
  assert.deepEqual(writes, ["profile-A"]);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    Array(2).fill([
      "marketing_delivery count=1 alert=marketing-delivery-ended-after-mark row=" + work.refusalId,
    ]),
  );
});

void test("an end during a mark is visible when the provider readback fails", async (t) => {
  const { behavior } = provider(t);
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  behavior.onWrite = async () => {
    await pool.execute("UPDATE egghead_MarketingOptOut SET endedAt=NOW(3) WHERE id=?", [
      work.refusalId,
    ]);
    behavior.onRead = async () => {
      throw new Error("provider unavailable");
    };
  };
  assert.equal(await deliverRefusal(db, work), "ended-after-mark");
  assert.equal(log.mock.callCount(), 1);
  assert.equal(await delivered(work.refusalId), null);
});

void test("a recent end still leaves any earlier open stop to check", async () => {
  const now = Date.now();
  const previous = {
    kind: "contact" as const,
    source: "mail-page",
    identifier: contact,
    refusedAt: new Date(now - 86400000),
  };
  await db.insert(stops).values([
    { ...previous, id: "earlier", eventKey: "first" },
    { ...previous, id: "ended", eventKey: "second", endedAt: new Date(now - 1000) },
  ]);
  await pool.query("UPDATE egghead_MarketingOptOut SET deliveredAt=NOW(3) WHERE id='earlier'");
  assert.deepEqual((await recoveryPage(db, now, false)).ids, ["earlier"]);
});
void test("a failed immediate handoff is still recoverable after the visit commits", async (t) => {
  const { writes } = provider(t);
  const log = t.mock.method(console, "error", () => {});
  t.mock.method(inngest, "send", async () => {
    throw new Error("private");
  });
  const saved = await unsubscribe(db, contact, null);
  assert.ok(saved.proof);
  const [refusalId] = (await recoveryPage(db, Date.now(), false)).ids;
  assert.ok(refusalId);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_delivery count=1 alert=marketing-delivery-dispatch row=" + refusalId]],
  );
  assert.equal(await deliverRefusal(db, { refusalId }), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
});
void test("a link is delivered at once even if confirmation was enabled too soon", async (t) => {
  process.env["EGGHEAD_MARKETING_CONFIRM"] = "true";
  const { writes } = provider(t);
  const result = await unsubscribe(db, contact, null);
  assert.equal(result.proof, undefined);
  assert.equal(await deliverRefusal(db, job()), "delivered");
  assert.deepEqual(writes, ["profile-A"]);
});

void test("an address that changes between discovery and the last read gets no mark", async (t) => {
  const { behavior, people, writes } = provider(t);
  behavior.onRead = async (id) => {
    if (id === "profile-A" && people[0]) people[0].identifiers.email = "moved@example.invalid";
  };
  assert.equal(await deliverRefusal(db, await visit()), "identity");
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshots(), []);
});
void test("a named report cannot attach an unrelated profile", async (t) => {
  const { writes } = provider(t);
  await sendReport({ recipient: email, customer_id: contact, cio_id: "profile-B" });
  assert.equal(await deliverRefusal(db, job()), "identity");
  assert.deepEqual(writes, []);
  assert.ok((await rows()).every((row) => row.source === "customerio-webhook"));
});
void test("a missing marker prevents even a lookup", async (t) => {
  const { reads } = provider(t);
  const work = await visit();
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='key'");
  assert.equal(await deliverRefusal(db, work), "unconfirmed");
  assert.deepEqual(reads, []);
});

const delivered = async (id: string) => {
  const [found] = await pool.execute("SELECT deliveredAt FROM egghead_MarketingOptOut WHERE id=?", [
    id,
  ]);
  return z.array(z.object({ deliveredAt: z.date().nullable() })).parse(found)[0]?.deliveredAt;
};

void test("both scans return only the new refusal among 200 completed ones", async () => {
  const now = Date.now();
  const row = {
    source: "mail-page",
    kind: "contact" as const,
    identifier: contact,
    refusedAt: new Date(now - 1000),
  };
  await db.insert(stops).values(
    Array.from({ length: 200 }, (_, i) => ({
      ...row,
      id: "done-" + i,
      eventKey: "event-" + i,
    })),
  );
  await pool.query("UPDATE egghead_MarketingOptOut SET deliveredAt=NOW(3) WHERE kind='contact'");
  await db.insert(stops).values({ ...row, id: "pending", eventKey: "current" });
  assert.deepEqual(await recoveryPage(db, now, true), { ids: ["pending"], next: null });
  assert.deepEqual(await recoveryPage(db, now, false), { ids: ["pending"], next: null });
});

void test("automatic recovery ends after seven days, without ending the refusal", async () => {
  const work = await visit();
  const [row] = await rows();
  assert.ok(row);
  const week = 7 * 86400000;
  assert.deepEqual((await recoveryPage(db, row.refusedAt.getTime() + week - 1, true)).ids, [
    work.refusalId,
  ]);
  assert.deepEqual((await recoveryPage(db, row.refusedAt.getTime() + week + 1, true)).ids, []);
  assert.equal((await rows())[0]?.endedAt, null);
});

const openStops = migration("marketing/open-stops.sql");
const isComment = (line = "") => line.startsWith("  -- ") && !line.startsWith("  -- AND");
/** Does what a comment of the query says, by its own words: it gets the line above
 * the comment and the one below it, and the comment itself. */
function follow(
  words: string[],
  edit: (above: string, below: string, comment: string) => [string, string],
) {
  const all = openStops.split("\n");
  const end = all.findIndex((line) => line.includes(words.at(-1) ?? "missing"));
  let start = end;
  while (isComment(all[start - 1])) start--;
  const comment = all
    .slice(start, end + 1)
    .map((line) => line.trim().slice(3))
    .join(" ");
  for (const word of words) assert.ok(comment.includes(word), word);
  const [above, below] = edit(all[start - 1] ?? "", all[end + 1] ?? "", comment);
  return [...all.slice(0, start - 1), above, below, ...all.slice(end + 2)].join("\n");
}
const openAnyAge = follow(["take out this line:"], (above) => [above, ""]);
const settledSince = (time: string) =>
  follow(["take out the line above", "replace the next line with: "], (_above, _below, comment) => [
    "",
    (comment.split("replace the next line with: ")[1] ?? "").replace("time in UTC", time),
  ]);
const openAfter = (last: { id: string; refusedAt: string }) =>
  follow(
    ["take away the two dashes before the next line", "fill in both of its values:"],
    (above, below) => [
      above,
      below
        .replace("-- ", "")
        .replace("last refusedAt", last.refusedAt)
        .replace("last id", last.id),
    ],
  );

void test("the list of old open stops picks what the hourly recovery picks", async () => {
  const now = Date.now();
  const refusals = [
    // A click by somebody signed in has an event for the contact and one for the account.
    ["a-contact", "click", "contact", "mail-page"],
    ["b-account", "click-account", "user", "mail-page"],
    ["c-found", "click", "cio", "customerio-link"],
    ["c-address", "click", "address", "mail-page"],
    ["d-copied", "click", "address", "mail-page", { originalId: "a-contact" }],
    // The first row of a report stands for the others, but not a copied or a found one.
    ["d-copied-report", "report", "user", "customerio-webhook", { originalId: "e-report" }],
    ["d-found", "report", "cio", "customerio-link"],
    ["e-report", "report", "address", "customerio-webhook"],
    ["f-report", "report", "contact", "customerio-webhook"],
    ["g-report", "report", "cio", "customerio-webhook"],
    // Without its first row, the next one does.
    ["h-released", "report-2", "address", "customerio-webhook", { endedAt: new Date(now) }],
    ["i-remains", "report-2", "cio", "customerio-webhook"],
    ["j-address-only", "report-3", "address", "customerio-webhook"],
    ["j-copied", "report-3", "contact", "customerio-webhook", { originalId: "j-address-only" }],
    ["k-delivered", "click-2", "contact", "mail-page"],
    ["l-ended", "click-3", "contact", "mail-page", { endedAt: new Date(now) }],
    ["m-conflict", "conflict", "contact", "customerio-conflict"],
    ["n-imported", "import", "address", "kit"],
    ["o-imported", "import-2", "contact", "customerio"],
    ["p-imported", "import-3", "user", "rails-opt-out"],
  ] as const;
  await db.insert(stops).values(
    refusals.map(([id, eventKey, kind, source, more], index) =>
      // Older by a minute each, so that the order isn't the order of the ids.
      Object.assign(
        { id, eventKey, kind, source, identifier: id },
        { refusedAt: new Date(now - index * 60_000) },
        more,
      ),
    ),
  );
  await pool.query("UPDATE egghead_MarketingOptOut SET deliveredAt=NOW(3) WHERE id='k-delivered'");
  const found = z.array(z.object({ id: z.string(), refusedAt: z.string(), who: z.string() }));
  const list = async (query = openStops) => found.parse((await pool.query(query))[0]);
  const idsOf = async (query?: string) => (await list(query)).map((row) => row.id);
  const { ids } = await recoveryPage(db, now, true);
  assert.deepEqual(ids, ["i-remains", "e-report", "b-account", "a-contact"]);
  assert.deepEqual(await list(), []);
  // Each of the changes that its comments name.
  assert.deepEqual(
    (await list(openAnyAge)).map((row) => [row.id, row.who]),
    [
      ["i-remains", "cio i-remains"],
      ["e-report", "cio d-found, cio g-report, contact f-report"],
      ["b-account", "user b-account"],
      ["a-contact", "cio c-found, contact a-contact"],
    ],
  );
  assert.deepEqual(await idsOf(settledSince("2026-12-01 00:00")), ["k-delivered"]);
  assert.deepEqual(await idsOf(settledSince("2126-12-01 00:00")), []);

  await pool.query(
    "UPDATE egghead_MarketingOptOut SET refusedAt=refusedAt - INTERVAL 8 DAY WHERE kind<>'key'",
  );
  // Neither source existed before December 2026, so the list starts there.
  const click = { kind: "contact", source: "mail-page", identifier: contact } as const;
  await db.insert(stops).values([
    { ...click, id: "q-before", eventKey: "q", refusedAt: new Date("2026-11-30T23:59:59.999Z") },
    { ...click, id: "r-first", eventKey: "r", refusedAt: new Date("2026-12-01T00:00:00Z") },
  ]);
  assert.deepEqual((await recoveryPage(db, now, true)).ids, []);
  assert.deepEqual(await idsOf(), ["r-first", ...ids]);
  const last = (await list())[2];
  assert.equal(last?.id, "e-report");
  assert.deepEqual(await idsOf(openAfter(last)), ["b-account", "a-contact"]);
});

void test("every press rechecks all open page work even after delivery", async (t) => {
  const { people, writes } = provider(t);
  await unsubscribe(db, contact, "member");
  const initial = [job(), job(1)] as const;
  await mapInOrder(initial, async (work) => {
    assert.equal(await deliverRefusal(db, work), "delivered");
    assert.ok(await delivered(work.refusalId));
  });
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, []);
  jobs.length = 0;
  await unsubscribe(db, contact, "member");
  const workIds = (await rows())
    .filter((r) => r.source === "mail-page" && (r.kind === "user" || r.kind === "contact"))
    .map((r) => r.id);
  assert.equal(workIds.length, 4);
  assert.deepEqual(
    jobs.map((_, i) => job(i).refusalId),
    workIds,
  );
  const added = workIds.filter((id) => !initial.some((work) => work.refusalId === id));
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, added);
  jobs.length = 0;
  await unsubscribe(db, contact, "member");
  assert.deepEqual(
    jobs.map((_, i) => job(i).refusalId),
    workIds,
  );
  assert.ok(people[0]);
  people[0].unsubscribed = false;
  assert.equal(await deliverRefusal(db, initial[0]), "delivered");
  assert.deepEqual(writes, ["profile-A", "profile-A"]);
});

for (const failure of ["profile-A", "profile-B"]) {
  void test(
    "only the work row completes after every profile confirms, failure on " + failure,
    async (t) => {
      const { behavior } = provider(t, [profile(), profile("profile-B", "other")]);
      await sendReport({ recipient: email });
      const work = job();
      behavior.onWrite = async (id) => {
        assert.equal(await delivered(work.refusalId), null);
        behavior.ignore = id === failure;
      };
      assert.equal(await deliverRefusal(db, work), "unconfirmed");
      assert.equal(await delivered(work.refusalId), null);
      assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, [work.refusalId]);
      behavior.onWrite = async () => {
        behavior.ignore = false;
      };
      assert.equal(await deliverRefusal(db, work), "delivered");
      assert.ok(await delivered(work.refusalId));
      const [completed] = await pool.query(
        "SELECT id FROM egghead_MarketingOptOut WHERE deliveredAt IS NOT NULL",
      );
      assert.deepEqual(completed, [{ id: work.refusalId }]);
    },
  );
}

const search = (address: string) => JSON.stringify({ find: address });
void test("only an empty member lookup at thirty minutes completes without an alert", async (t) => {
  const { reads, writes } = provider(t, []);
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  const link = (await rows()).find((r) => r.kind === "contact");
  assert.ok(member && link);
  const log = t.mock.method(console, "error", () => {});
  const info = t.mock.method(console, "info", () => {});
  const first: unknown[] = [];
  const run = await runDeliveryJob({ refusalId: member.id }, async () => {
    first.push(await delivered(member.id));
  });
  assert.deepEqual(first, [null]);
  assert.equal(run.result, "delivered");
  // Before it settles, a search has to find our test profile.
  assert.deepEqual(reads, [
    ...Array.from({ length: 4 }, () => search(email)),
    search(ownProfile.email),
  ]);
  assert.ok(await delivered(member.id));
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(
    info.mock.calls.map((c) => c.arguments),
    [["marketing_delivery missing_member_profile=1 row=" + member.id]],
  );
  const missing = await runDeliveryJob({ refusalId: link.id }, async () => {});
  assert.equal(missing.result, "missing-contact");
  assert.equal(await delivered(link.id), null);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_delivery count=1 alert=marketing-delivery-missing-contact row=" + link.id]],
  );
  assert.deepEqual(writes, []);
});

type Provider = ReturnType<typeof provider>["behavior"];
const searches: Record<string, (behavior: Provider) => void> = {
  "a key for another workspace": (behavior) => (behavior.own = []),
  "another profile at our test address": (behavior) => (behavior.own = ["number-B"]),
  "two profiles at our test address": (behavior) => (behavior.own = [ownProfile.cio, "number-B"]),
  "no test profile named": () => delete process.env["EGGHEAD_MARKETING_RELAY_CHECK"],
  "somebody's own address as the test profile": () =>
    Object.assign(process.env, { EGGHEAD_MARKETING_RELAY_CHECK: email + ",contact-T,number-T" }),
  "no answer about our test profile": (behavior) =>
    Object.assign(behavior, {
      failure: () => Response.json({ error: "unavailable" }, { status: 502 }),
      failsAt: (call: ReturnType<typeof relayCall>) => call.find === ownProfile.email,
    }),
};
for (const [name, change] of Object.entries(searches))
  void test("an empty search settles nothing with " + name, async (t) => {
    const { behavior, people, writes } = provider(t, []);
    const log = t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    change(behavior);
    await unsubscribe(db, contact, "member");
    const member = (await rows()).find((r) => r.kind === "user");
    assert.ok(member);
    const run = await runDeliveryJob({ refusalId: member.id }, async () => {});
    assert.equal(run.result, "unconfirmed");
    assert.equal(await delivered(member.id), null);
    assert.deepEqual(
      log.mock.calls.map((c) => c.arguments),
      [["marketing_delivery count=1 alert=marketing-delivery-unconfirmed row=" + member.id]],
    );
    assert.ok((await recoveryPage(db, Date.now(), true)).ids.includes(member.id));
    // Once the search works again, the stop goes through by itself.
    people.push(profile());
    assert.equal(await deliverRefusal(db, { refusalId: member.id }), "delivered");
    assert.deepEqual(writes, ["profile-A"]);
  });

// What the README says about one that was closed by mistake: its event once more.
void test("a stop that was closed by mistake goes through when its event is sent again", async (t) => {
  const person = profile();
  const { people, writes } = provider(t, []);
  t.mock.method(console, "info", () => {});
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  assert.ok(member);
  await runDeliveryJob({ refusalId: member.id }, async () => {});
  assert.ok(await delivered(member.id));
  // Eight days later recovery no longer looks at it, closed or not.
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET refusedAt=refusedAt - INTERVAL 8 DAY WHERE kind<>'key'",
  );
  assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, []);
  people.push(person);
  const again = await runDeliveryJob({ refusalId: member.id }, async () => {});
  assert.equal(again.result, "delivered");
  assert.deepEqual(writes, ["profile-A"]);
});

void test("a stop that settled on a wrong answer goes through when its event is sent again", async (t) => {
  const person = { ...profile(), unsubscribed: true };
  const { writes } = provider(t, [person]);
  const work = await visit();
  assert.equal((await runDeliveryJob(work, async () => {})).result, "delivered");
  assert.ok(await delivered(work.refusalId));
  assert.deepEqual(writes, []);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET refusedAt=refusedAt - INTERVAL 8 DAY WHERE kind<>'key'",
  );
  // In truth nobody had stopped this profile.
  person.unsubscribed = false;
  assert.equal((await runDeliveryJob(work, async () => {})).result, "delivered");
  assert.deepEqual(writes, ["profile-A"]);
});

type Step = (call: ReturnType<typeof relayCall>) => boolean;
const steps: Record<string, Step> = {
  "the contact": (call) => call.person?.by === "contact",
  "the profile": (call) => call.person?.by === "cio",
  "the stop": (call) => call.stop !== undefined,
};
for (const [failure, answer] of Object.entries(relayFailures))
  for (const [step, failsAt] of Object.entries(steps)) {
    // For a person a marked 404 is an answer: nobody has that number.
    if (failure.startsWith("a marked") && step !== "the stop") continue;
    void test("no answer for " + step + " keeps the stop open, relay " + failure, async (t) => {
      const { behavior, writes } = provider(t);
      const log = t.mock.method(console, "error", () => {});
      t.mock.method(console, "warn", () => {});
      const work = await visit();
      Object.assign(behavior, { failure: answer, failsAt });
      const run = await runDeliveryJob(work, async () => {});
      assert.equal(run.result, "unconfirmed");
      assert.equal(await delivered(work.refusalId), null);
      assert.deepEqual(writes, []);
      const lines = log.mock.calls.map((c) => String(c.arguments[0]));
      assert.equal(
        lines.at(-1),
        "marketing_delivery count=1 alert=marketing-delivery-unconfirmed row=" + work.refusalId,
      );
      assert.equal(
        lines.filter((line) => line.endsWith("alert=marketing-relay-day-limit")).length,
        failure === "over the day" ? 4 : 0,
      );
      assert.deepEqual((await recoveryPage(db, Date.now(), true)).ids, [work.refusalId]);
      behavior.failure = undefined;
      assert.equal(await deliverRefusal(db, work), "delivered");
      assert.deepEqual(writes, ["profile-A"]);
      assert.ok(await delivered(work.refusalId));
    });
  }

for (const [failure, answer] of Object.entries(relayFailures))
  void test("a member isn't settled as missing by a relay " + failure, async (t) => {
    const { behavior } = provider(t, []);
    const log = t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    await unsubscribe(db, contact, "member");
    const member = (await rows()).find((r) => r.kind === "user");
    assert.ok(member);
    behavior.failure = answer;
    const run = await runDeliveryJob({ refusalId: member.id }, async () => {});
    assert.equal(run.result, "unconfirmed");
    assert.equal(await delivered(member.id), null);
    assert.ok(log.mock.callCount() > 0);
  });

void test("a disappeared profile on a member event still needs review", async (t) => {
  const { behavior } = provider(t);
  behavior.gone = true;
  await unsubscribe(db, contact, "member");
  const member = (await rows()).find((r) => r.kind === "user");
  assert.ok(member);
  const log = t.mock.method(console, "error", () => {});
  const run = await runDeliveryJob({ refusalId: member.id }, async () => {});
  assert.equal(run.result, "missing-profile");
  assert.equal(await delivered(member.id), null);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["marketing_delivery count=1 alert=marketing-delivery-missing-profile row=" + member.id]],
  );
});
