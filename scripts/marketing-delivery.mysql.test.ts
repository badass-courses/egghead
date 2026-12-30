import assert from "node:assert/strict";
import { closeEggheadDatabase } from "../apps/web/src/db/adapter";
import { runDeliveryJob } from "../apps/web/test/content/marketing-delivery-job";
import { readFileSync } from "node:fs";
import { after, beforeEach, test } from "node:test";
import { drizzle } from "drizzle-orm/mysql2";
import { ne } from "drizzle-orm";
import mysql from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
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
process.env["DATABASE_URL"] = new URL("/marketing_delivery_test", databaseUrl).href;
const pool = mysql.createPool(process.env["DATABASE_URL"]);
after(closeEggheadDatabase);
const db = drizzle(pool);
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
await pool.query(migration("signup/migrations/0004-member-email-change.sql"));
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, createdAt DATETIME(3))",
);
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY, liftedAt DATETIME)",
);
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
    CUSTOMERIO_APP_API_KEY: "synthetic-reader",
    CUSTOMERIO_TRACK_SITE_ID: "site",
    CUSTOMERIO_TRACK_API_KEY: "synthetic-writer",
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
    onRead: async (_id: string) => {},
    onWrite: async (_id: string) => {},
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const target = new URL(url);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    if (init.method === "PUT") {
      const id = target.pathname.split("/").at(-1)?.slice(4) ?? "";
      writes.push(id);
      const person = people.find((p) => p.identifiers.cio_id === id);
      assert.ok(typeof init.body === "string");
      const body = JSON.parse(init.body);
      if ("id" in body || "email" in body) people.length = 0;
      assert.deepEqual(body, { unsubscribed: true, _update: true });
      assert.equal(url, "https://track.customer.io/api/v1/customers/cio_" + id);
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Basic " + Buffer.from("site:synthetic-writer").toString("base64"),
      );
      assert.ok(person);
      await behavior.onWrite(id);
      if (!behavior.ignore) {
        person.unsubscribed = true;
        person.attributes.cio_subscription_preferences = "";
      }
      if (behavior.gone) people.splice(people.indexOf(person), 1);
      return new Response(null, { status: 200 });
    }
    assert.equal(target.origin, "https://api.customer.io");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-reader");
    reads.push(url);
    if (target.searchParams.has("email"))
      return Response.json({
        results: people
          .filter((p) => p.identifiers.email === target.searchParams.get("email"))
          .map((p) => p.identifiers),
      });
    const lookup = target.pathname.split("/").at(-2) ?? "";
    await behavior.onRead(lookup);
    const field = target.searchParams.get("id_type") === "cio_id" ? "cio_id" : "id";
    const customer = people.find((p) => p.identifiers[field] === lookup);
    return customer ? Response.json({ customer }) : new Response(null, { status: 404 });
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
  assert.equal(
    reads.at(-1),
    "https://api.customer.io/v1/customers/profile-A/attributes?id_type=cio_id",
  );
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

void test("off and read-only hosts need neither keys for the provider nor a choices table", async (t) => {
  const { reads } = provider(t);
  const work = await visit();
  delete process.env["EGGHEAD_MARKETING_DELIVERY"];
  delete process.env["CUSTOMERIO_APP_API_KEY"];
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
  void test("a verified " + reason + " stop preserves the choices without a write", async (t) => {
    const { writes, people } = provider(t, [profile("profile-A", contact, email, settings)]);
    const start = JSON.stringify(people);
    assert.equal(await deliverRefusal(db, await visit()), "delivered");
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
  assert.equal(await deliverRefusal(db, await visit()), "delivered");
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
  await scan();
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

void test("a snapshot failure cannot prevent the stop and reveals only a local row", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const log = t.mock.method(console, "error", () => {});
  await pool.query(
    "CREATE TRIGGER fail_snapshot BEFORE INSERT ON egghead_MarketingSavedChoice FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private'",
  );
  try {
    assert.equal(await deliverRefusal(db, work), "delivered");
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
  assert.equal(await deliverRefusal(db, job(1)), "delivered");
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
void test("a deletion block and a later address move prevent any mark or link", async (t) => {
  const { writes } = provider(t);
  const work = await visit();
  const hash = await suppressionHmac(email, block);
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [hash]);
  assert.equal(await deliverRefusal(db, work), "blocked");
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange VALUES (UUID(),'member',?,?,'released',DATE_ADD(NOW(),INTERVAL 1 DAY))",
    [hash, hash],
  );
  assert.equal(await deliverRefusal(db, work), "identity");
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshots(), []);
  assert.equal((await rows()).length, 1);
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
    assert.equal(await saving, "ended");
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
  assert.deepEqual([...first.ids, ...next.ids].toSorted(), events.map((e) => e.id).toSorted());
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
void test("a retracted event cannot mark a profile on retry", async (t) => {
  const { behavior, writes } = provider(t);
  behavior.ignore = true;
  const work = await visit();
  const run = await runDeliveryJob(work, async () => {
    await pool.execute("UPDATE egghead_MarketingOptOut SET endedAt=NOW() WHERE id=?", [
      work.refusalId,
    ]);
  });
  assert.equal(run.result, "ended");
  assert.deepEqual(writes, ["profile-A"]);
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
