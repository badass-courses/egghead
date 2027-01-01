import { markerRow } from "../apps/web/src/marketing/marker";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sql } from "drizzle-orm";
import type { PoolConnection } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { z } from "zod";
import { identifyCustomerIo } from "../apps/web/src/coursebuilder/customer-io";
import {
  assertLocalDockerDatabaseUrl,
  closeEggheadMysqlPool,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import { marketingOptOut } from "../apps/web/src/db/marketing-opt-out";
import { copyAddressRefusals, copyAtSignup } from "../apps/web/src/marketing/copy";
import {
  endMarketingOptOut,
  maySendMarketing,
  saveMarketingOptOut,
} from "../apps/web/src/marketing/opt-out";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

const url = process.env["MARKETING_MYSQL_URL"];
if (!url) throw new Error("Use a disposable local marketing_test database");
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = url;
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const key = "synthetic-erasure";
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;
const pool = getEggheadMysqlPool();
after(closeEggheadMysqlPool);
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY, liftedAt DATETIME)",
);
await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?, NOW())", [
  await suppressionHmac("gone@example.invalid", key),
]);
const noLinks = { contactGuids: [], cioIds: [] };
const person = {
  userId: "member",
  email: "member@example.invalid",
  contactGuids: ["other", "contact"],
  cioIds: ["profile"],
};

const db = drizzle(pool);
const marketingKey = "synthetic-marketing";
const all = () =>
  db
    .select()
    .from(marketingOptOut)
    .where(sql`kind <> 'key'`);
const event = {
  source: "synthetic",
  eventId: "first",
  refusedAt: new Date("2025-01-01T00:00:00Z"),
};
const ddl = (file: string) =>
  readFileSync(new URL("../apps/web/src/" + file, import.meta.url), "utf8");

void test("with both switches off a failed block check still throws only its number", async () => {
  delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
  delete process.env["EGGHEAD_MARKETING_LIST_VERIFIED"];
  await pool.query("RENAME TABLE egghead_ErasureSuppression TO offline_blocks");
  try {
    await assert.rejects(maySendMarketing(person), (e) => numberOnly(e, 1146));
  } finally {
    await pool.query("RENAME TABLE offline_blocks TO egghead_ErasureSuppression");
  }
});

void test("identification keeps the send check by default and refuses an unavailable marketing list when enabled", async () => {
  let calls = 0;
  const identify = async () => ++calls;
  delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
  delete process.env["EGGHEAD_MARKETING_LIST_VERIFIED"];
  const connection = await pool.getConnection();
  const questions = async () => {
    const [rows] = await connection.query("SHOW SESSION STATUS LIKE 'Questions'");
    return z.array(z.object({ Value: z.coerce.number() })).parse(rows)[0]?.Value ?? 0;
  };
  try {
    const before = await questions();
    const off = drizzle(connection);
    await copyAddressRefusals(off, person.userId, person.email);
    await saveMarketingOptOut(off, { ...event, ...person });
    await endMarketingOptOut(off, { email: person.email, rowIds: ["unknown"], clickId: "off" });
    assert.equal(await questions(), before + 1);
  } finally {
    connection.release();
  }
  assert.deepEqual(await identifyCustomerIo({ ...person, identify }), {
    status: "identified",
    result: 1,
  });
  delete process.env["EGGHEAD_MARKETING_LIST_VERIFIED"];
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  assert.deepEqual(await identifyCustomerIo({ ...person, identify }), { status: "suppressed" });
  assert.equal(calls, 1);
});

void test("refuse on either empty or unreadable list, unverified data, missing keys and uncertain identities", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  await pool.query(
    "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, createdAt TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3))",
  );
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?, ?)", [
    person.userId,
    person.email,
  ]);
  await pool.query(ddl("signup/migrations/0004-member-email-change.sql"));
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = marketingKey;
  process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] = "true";
  assert.equal(await maySendMarketing(person), false);
  await pool.query(ddl("marketing/migrations/0001-marketing-opt-out.sql"));
  assert.equal(await maySendMarketing(person), false);
  await assert.rejects(saveMarketingOptOut(db, { ...event, ...person }), (e) => numberOnly(e, 0));
  assert.match(String(warnings.mock.calls.at(-1)?.arguments), /alert=marketing-save/);
  assert.deepEqual(await all(), []);
  warnings.mock.resetCalls();
  await db.insert(marketingOptOut).values(markerRow(marketingKey));
  assert.equal(await maySendMarketing(person), false);
  delete process.env["EGGHEAD_MARKETING_LIST_VERIFIED"];
  await saveMarketingOptOut(db, { ...event, email: "unrelated@example.invalid" });
  assert.equal((await all()).length, 1);
  assert.equal(await maySendMarketing(person), false);
  assert.match(String(warnings.mock.calls.at(-1)?.arguments), /alert=marketing-unverified/);
  process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] = "true";
  assert.equal(await maySendMarketing(person), true);
  await mapInOrder(
    [
      "EGGHEAD_MARKETING_HMAC_KEY",
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
      "EGGHEAD_MARKETING_LIST_VERIFIED",
    ],
    async (variable) => {
      const original = process.env[variable];
      process.env[variable] = " ";
      assert.equal(await maySendMarketing(person), false);
      process.env[variable] = original;
    },
  );
  await mapInOrder(
    [{ userId: "" }, { userId: "unknown" }, { email: " " }, { email: "another@example.invalid" }],
    async (input) => assert.equal(await maySendMarketing({ ...person, ...input }), false),
  );
  await pool.query("DELETE FROM egghead_ErasureSuppression");
  assert.equal(await maySendMarketing(person), false);
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?, NOW())", [
    await suppressionHmac(person.email, key),
  ]);
  assert.equal(await maySendMarketing(person), false);
  await pool.query("RENAME TABLE egghead_ErasureSuppression TO hidden");
  assert.equal(await maySendMarketing(person), false);
  await pool.query("RENAME TABLE hidden TO egghead_ErasureSuppression");
  await pool.execute("UPDATE egghead_ErasureSuppression SET hmac=?", [
    await suppressionHmac("gone@example.invalid", key),
  ]);
  assert.equal(await maySendMarketing(person), true);
  assert.equal(warnings.mock.callCount(), 11);
  for (const { arguments: args } of warnings.mock.calls)
    assert.match(String(args), /^marketing_refused count=1 alert=marketing-[a-z-]+$/);
});

void test("a changed marker or whitespace stops mail, save and confirmation", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  const before = await all();
  try {
    await mapInOrder(["wrong", " " + marketingKey, marketingKey + "\n"], async (value) => {
      process.env["EGGHEAD_MARKETING_HMAC_KEY"] = value;
      assert.equal(await maySendMarketing(person), false);
      await assert.rejects(saveMarketingOptOut(db, { ...person, ...event, eventId: "new" }), (e) =>
        numberOnly(e, 0),
      );
      await assert.rejects(
        endMarketingOptOut(db, {
          email: "unrelated@example.invalid",
          rowIds: before.map((r) => r.id),
          clickId: "later",
        }),
      );
      assert.match(String(warnings.mock.calls.at(-1)?.arguments), /alert=marketing-save/);
    });
  } finally {
    process.env["EGGHEAD_MARKETING_HMAC_KEY"] = marketingKey;
  }
  assert.deepEqual(await all(), before);
});

void test("any single open identifier wins, even on a second contact, and only the named rows end", async () => {
  const unrelated = await suppressionHmac("unrelated@example.invalid", marketingKey);
  await mapInOrder(
    [
      { contactGuids: ["contact"] },
      { cioIds: ["profile"] },
      { userId: person.userId },
      { email: " MEMBER@EXAMPLE.INVALID " },
    ],
    async (input) => {
      const no = { ...event, ...input, eventId: JSON.stringify(input) };
      await Promise.all([saveMarketingOptOut(db, no), saveMarketingOptOut(db, no)]);
      assert.equal(await maySendMarketing(person), false);
      assert.deepEqual(
        await identifyCustomerIo({ ...person, identify: async () => assert.fail() }),
        {
          status: "suppressed",
        },
      );
      const row = (await all()).find((r) => !r.endedAt && r.identifier !== unrelated);
      assert.ok(row);
      const click = {
        clickId: "confirmed",
        rowIds: [row.id],
        ...("email" in input
          ? { email: person.email }
          : { userId: person.userId, contactGuids: person.contactGuids, cioIds: person.cioIds }),
      };
      await endMarketingOptOut(db, click);
      const ended = (await all()).find((r) => r.id === row.id);
      assert.equal(ended?.endReason, "click");
      await endMarketingOptOut(db, { ...click, clickId: "later" });
      await saveMarketingOptOut(db, no);
      assert.deepEqual(
        (await all()).find((r) => r.id === row.id),
        ended,
      );
      assert.equal(await maySendMarketing(person), true);
    },
  );
  await saveMarketingOptOut(db, { ...event, eventId: "case", contactGuids: ["CONTACT", " "] });
  assert.equal(await maySendMarketing(person), false);
  const openContact = (await all()).filter((r) => r.kind === "contact" && !r.endedAt);
  await endMarketingOptOut(db, {
    userId: person.userId,
    contactGuids: ["CoNtAcT"],
    clickId: "case-yes",
    rowIds: openContact.map((r) => r.id),
  });
  assert.equal(await maySendMarketing(person), true);
  assert.doesNotMatch(JSON.stringify(await all()), /@/);
  await assert.rejects(saveMarketingOptOut(db, { ...event, email: " " }));
});

void test("a named refusal blocks the shared mailbox without following its next holder", async () => {
  const ann = { ...noLinks, userId: "ann", email: "shared@example.invalid" };
  const bob = { ...noLinks, userId: "bob", email: ann.email };
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [ann.userId, ann.email]);
  const no = { ...event, ...ann, eventId: "shared" };
  await saveMarketingOptOut(db, no);
  await pool.execute("UPDATE egghead_User SET email='new@example.invalid' WHERE id='ann'");
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [bob.userId, bob.email]);
  await db.transaction((tx) => copyAddressRefusals(tx, bob.userId, bob.email));
  assert.equal(await maySendMarketing(bob), false);
  const ids = (await all()).map((r) => r.id);
  await endMarketingOptOut(db, { email: bob.email, clickId: "mailbox", rowIds: ids });
  await endMarketingOptOut(db, { userId: bob.userId, clickId: "account", rowIds: ids });
  assert.equal(await maySendMarketing(bob), true);
  assert.equal(await maySendMarketing({ ...ann, email: "new@example.invalid" }), false);
  assert.equal(
    (await all()).some((r) => r.kind === "user" && r.identifier === bob.userId),
    false,
  );
  await saveMarketingOptOut(db, {
    ...event,
    userId: bob.userId,
    email: "third@example.invalid",
    contactGuids: ["wrong"],
    cioIds: ["correct"],
    eventId: "conflict",
  });
  const conflict = (await all()).filter(
    (r) => r.identifier === "correct" || r.identifier === "wrong" || r.identifier === "bob",
  );
  assert.deepEqual(
    conflict.map((r) => r.identifier),
    ["correct"],
  );
  assert.equal(await maySendMarketing(bob), true);
});

void test("a message sent to a recorded former address still reaches the right member", async () => {
  const former = "prior@example.invalid";
  const current = { ...noLinks, userId: "leaver", email: "now@example.invalid" };
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    current.userId,
    current.email,
  ]);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (UUID(),?,?,?,'done')",
    [current.userId, await suppressionHmac(former, key), await suppressionHmac(current.email, key)],
  );
  await saveMarketingOptOut(db, {
    ...event,
    userId: current.userId,
    email: former,
    eventId: "history",
  });
  assert.equal(await maySendMarketing(current), false);
  assert.ok(
    (await all()).some(
      (row) => row.kind === "user" && row.identifier === current.userId && !row.endedAt,
    ),
  );
});

async function waitForLock(a: PoolConnection, threadId: number) {
  const deadline = Date.now() + 5000;
  const observe = async (): Promise<void> => {
    const [waiting] = await a.execute(
      "SELECT 1 FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=? AND trx_state='LOCK WAIT'",
      [threadId],
    );
    if (Array.isArray(waiting) && waiting.length) return;
    if (Date.now() > deadline) assert.fail("Expected a competing lock");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return observe();
  };
  await observe();
}

void test("two connections race an older confirmation against a new refusal", async () => {
  const account = { ...noLinks, userId: "racing", email: "race@example.invalid" };
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    account.userId,
    account.email,
  ]);
  await saveMarketingOptOut(db, { ...event, userId: account.userId, eventId: "before" });
  const first = (await all()).find((r) => r.identifier === account.userId);
  assert.ok(first);
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  try {
    let saving: Promise<void> | undefined;
    await drizzle(a).transaction(async (tx) => {
      await endMarketingOptOut(tx, { userId: account.userId, clickId: "yes", rowIds: [first.id] });
      saving = saveMarketingOptOut(drizzle(b), {
        ...event,
        userId: account.userId,
        eventId: "after",
        refusedAt: new Date(),
      });
      await waitForLock(a, b.threadId);
    });
    await saving;
    assert.equal(await maySendMarketing(account), false);
    assert.equal(
      (await all()).filter((r) => r.identifier === account.userId && !r.endedAt).length,
      1,
    );
  } finally {
    a.release();
    b.release();
  }
});

void test("a recipient with an unknown account keeps the address and matching profile", async () => {
  const email = "unmatched@example.invalid";
  const refusal = {
    ...event,
    eventId: "unmatched",
    email,
    userId: "missing",
    contactGuids: ["unmatched-contact"],
  };
  await saveMarketingOptOut(db, refusal);
  await saveMarketingOptOut(db, { ...refusal, cioIds: ["unmatched-profile"] });
  const address = await suppressionHmac(email, marketingKey);
  const rows = await all();
  const anchor = rows.find((row) => row.identifier === address);
  assert.ok(anchor);
  assert.deepEqual(
    rows
      .filter((row) => row.eventKey === anchor.eventKey)
      .map((row) => row.identifier)
      .toSorted(),
    [address, "unmatched-profile"].toSorted(),
  );
});

void test("a named click after release spares the new owner, a mailbox-only click protects them", async () => {
  const email = "released@example.invalid";
  const userId = "previous";
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    userId,
    "elsewhere@example.invalid",
  ]);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'released','2025-02-01')",
    [
      userId,
      await suppressionHmac(email, key),
      await suppressionHmac("elsewhere@example.invalid", key),
    ],
  );
  const hash = await suppressionHmac(email, marketingKey);
  await saveMarketingOptOut(db, { ...event, userId, email, eventId: "earlier" });
  assert.equal(
    (await all()).some((r) => r.identifier === hash),
    false,
  );
  await saveMarketingOptOut(db, {
    ...event,
    userId,
    email,
    eventId: "newer",
    refusedAt: new Date("2025-02-01T00:00:00Z"),
  });
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES ('successor',?)", [email]);
  const successor = { ...noLinks, userId: "successor", email };
  await saveMarketingOptOut(db, {
    ...event,
    userId,
    email,
    eventId: "named-click",
    refusedAt: new Date("2025-04-01"),
  });
  assert.equal(await maySendMarketing(successor), true);
  assert.equal((await all()).filter((r) => r.identifier === userId).length, 3);
  await saveMarketingOptOut(db, {
    ...event,
    email,
    eventId: "mailbox-click",
    refusedAt: new Date("2025-02-01"),
  });
  assert.equal(await maySendMarketing(successor), false);
  assert.equal((await all()).filter((r) => r.identifier === hash && !r.endedAt).length, 1);
});

void test("a block on a different account cannot discard a recipient's refusal", async () => {
  const userId = "blocked";
  const email = "valid-recipient@example.invalid";
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    userId,
    "gone@example.invalid",
  ]);
  await saveMarketingOptOut(db, { ...event, eventId: "other-recipient", userId, email });
  const address = await suppressionHmac(email, marketingKey);
  const rows = await all();
  assert.ok(rows.some((r) => r.kind === "address" && r.identifier === address));
  assert.equal(
    rows.some((r) => r.kind === "user" && r.identifier === userId),
    false,
  );
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", [
    await suppressionHmac(email, key),
  ]);
  await saveMarketingOptOut(db, { ...event, eventId: "other-recipient", email, cioIds: ["retry"] });
  assert.equal(
    (await all()).some((r) => r.identifier === "retry"),
    false,
  );
});

void test("save keeps the mailbox and profile when a contact ID is unusable, and send refuses it", async (t) => {
  const alarms = t.mock.method(console, "error", () => {});
  const email = "reader@example.invalid";
  const contactGuids = ["contact@example.invalid", "valid-contact", "another invalid id"];
  await saveMarketingOptOut(db, {
    ...event,
    eventId: "partial",
    email,
    contactGuids,
    cioIds: ["valid-profile"],
  });
  assert.deepEqual(
    alarms.mock.calls.map((call) => call.arguments),
    [["marketing_identifier_omitted count=1 alert=marketing-identifier"]],
  );
  const hash = await suppressionHmac(email, marketingKey);
  const rows = await all();
  const anchor = rows.find((row) => row.identifier === hash);
  assert.ok(anchor);
  assert.deepEqual(
    rows
      .filter((row) => row.eventKey === anchor.eventKey)
      .map((row) => row.identifier)
      .toSorted(),
    [hash, "valid-contact", "valid-profile"].toSorted(),
  );
  await assert.rejects(
    saveMarketingOptOut(db, {
      ...event,
      eventId: "unusable",
      contactGuids: ["contact@example.invalid"],
    }),
    { errno: 0, message: "0" },
  );
  assert.equal(alarms.mock.callCount(), 2);
  assert.equal(
    await maySendMarketing({ ...person, contactGuids: ["contact@example.invalid"] }),
    false,
  );
  assert.equal(alarms.mock.callCount(), 3);
  assert.doesNotMatch(
    JSON.stringify([await all(), alarms.mock.calls.map((call) => call.arguments)]),
    /@/,
  );
});

void test("a profile can stop mail after its account is gone", async () => {
  const refusal = { ...event, eventId: "profile-only", userId: "deleted" };
  await saveMarketingOptOut(db, { ...refusal, cioIds: ["remaining-profile"] });
  const rows = await all();
  const profile = rows.find((r) => r.kind === "cio" && r.identifier === "remaining-profile");
  assert.ok(profile);
  assert.equal(rows.filter((r) => r.eventKey === profile.eventKey).length, 1);
  await assert.rejects(saveMarketingOptOut(db, { ...refusal, eventId: "no-identity" }), {
    errno: 0,
    message: "0",
  });
});

void test("verification alone, missing lists and blank linked IDs all refuse", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal(await maySendMarketing(person), true);
  delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
  try {
    assert.equal(await maySendMarketing(person), false);
  } finally {
    process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  }
  assert.equal(await maySendMarketing({ ...person, contactGuids: [" "] }), false);
  assert.equal(await maySendMarketing({ ...person, cioIds: [""] }), false);
  const incomplete = { ...person };
  Reflect.deleteProperty(incomplete, "cioIds");
  assert.equal(await maySendMarketing(incomplete), false);
  assert.equal(warnings.mock.callCount(), 4);
  assert.equal(await maySendMarketing({ ...person, ...noLinks }), true);
});

void test("a click ends only its named row, and a fresh refusal after a yes is a new event", async (t) => {
  const member = { ...noLinks, userId: "acts", email: "actions@example.invalid" };
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
    member.userId,
    member.email,
  ]);
  const first = { ...event, userId: member.userId, eventId: "act-one" };
  await saveMarketingOptOut(db, first);
  const rows = async () =>
    (await all()).filter((r) => r.identifier === member.userId && !r.endedAt);
  const [row] = await rows();
  assert.ok(row);
  await saveMarketingOptOut(db, { ...first, eventId: "act-two" });
  await endMarketingOptOut(db, { userId: member.userId, clickId: "yes-one", rowIds: [row.id] });
  assert.equal(await maySendMarketing(member), false);
  const [next] = await rows();
  assert.ok(next);
  await endMarketingOptOut(db, { userId: member.userId, clickId: "yes-two", rowIds: [next.id] });
  assert.equal(await maySendMarketing(member), true);
  const warnings = t.mock.method(console, "error", () => {});
  await saveMarketingOptOut(db, first);
  assert.equal(await maySendMarketing(member), true);
  assert.match(String(warnings.mock.calls[0]?.arguments), /count=1 alert=marketing-ended-replay/);
  await saveMarketingOptOut(db, { ...first, eventId: "act-three" });
  assert.equal(await maySendMarketing(member), false);
});

void test("a delayed mailbox refusal follows the first move after it, even after release", async () => {
  const email = "late@example.invalid";
  const moved = "changed@example.invalid";
  const userId = "moved";
  const old = await suppressionHmac(email, key);
  await pool.execute(
    "INSERT INTO egghead_User (id,email,createdAt) VALUES (?,?,'2024-01-01'),('later-holder','later@example.invalid','2025-02-01')",
    [userId, moved],
  );
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'released','2025-01-10'),(UUID(),'later-holder',?,?,'done','2025-02-10')",
    [
      userId,
      old,
      await suppressionHmac(moved, key),
      old,
      await suppressionHmac("later@example.invalid", key),
    ],
  );
  await saveMarketingOptOut(db, { ...event, email, eventId: "delayed" });
  const rows = await all();
  assert.ok(rows.some((r) => r.identifier === userId));
  assert.equal(
    rows.some((r) => r.identifier === "later-holder"),
    false,
  );
  const former = await suppressionHmac(email, marketingKey);
  const current = await suppressionHmac(moved, marketingKey);
  assert.equal(
    rows.some((r) => r.identifier === former),
    false,
  );
  assert.ok(rows.some((r) => r.identifier === current));
});

void test("a block replaces just its own address when a member says no", async (t) => {
  const userId = "returned";
  const email = "returned@example.invalid";
  const former = "blocked-former@example.invalid";
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [userId, email]);
  const currentHash = await suppressionHmac(email, key);
  const old = await suppressionHmac(former, key);
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW()),(?,NULL)", [
    currentHash,
    old,
  ]);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (UUID(),?,?,?,'released')",
    [userId, old, currentHash],
  );
  const act = {
    ...event,
    userId,
    email,
    contactGuids: ["returned-contact"],
    cioIds: ["returned-profile"],
    eventId: "returned",
  };
  await saveMarketingOptOut(db, act);
  await saveMarketingOptOut(db, { ...act, email: former, eventId: "returned-former" });
  const saved = await all();
  const rows = saved.filter((r) => r.identifier === userId);
  assert.equal(rows.length, 2);
  for (const row of rows)
    assert.deepEqual(
      saved
        .filter((r) => r.eventKey === row.eventKey)
        .map((r) => r.kind)
        .toSorted(),
      ["cio", "contact", "user"],
    );
  const warnings = t.mock.method(console, "error", () => {});
  await saveMarketingOptOut(db, { ...event, email, eventId: "blocked-alone" });
  assert.match(String(warnings.mock.calls[0]?.arguments), /count=1 alert=marketing-blocked/);
});

void test("a later departure supersedes an earlier release when copying a mailbox", async () => {
  const email = "repeated@example.invalid";
  const hash = await suppressionHmac(email, key);
  const next = await suppressionHmac("again@example.invalid", key);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'again',?,?,'released','2024-01-01'),(UUID(),'again',?,?,'released','2026-01-01')",
    [hash, next, hash, next],
  );
  await pool.execute(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('repeated','repeat','address',?,'test','2025-01-01'),('owner','repeat','user','again','test','2025-01-01')",
    [await suppressionHmac(email, marketingKey)],
  );
  await db.transaction((tx) => copyAddressRefusals(tx, "later-signup", email));
  assert.equal(
    (await all()).some((r) => r.identifier === "later-signup"),
    false,
  );
});

void test("after a move an address-only click follows the last holder until release", async (t) => {
  const email = "unreleased@example.invalid";
  const moved = "kept@example.invalid";
  const old = await suppressionHmac(email, key);
  const current = await suppressionHmac(moved, key);
  await pool.execute(
    "INSERT INTO egghead_User (id,email,createdAt) VALUES ('held',?,'2024-01-01')",
    [moved],
  );
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'earlier',?,?,'released','2024-01-01'),(UUID(),'held',?,?,'done','2024-12-31 23:55:00')",
    [old, current, old, current],
  );
  await saveMarketingOptOut(db, { ...event, eventId: "after-move", email });
  const hash = await suppressionHmac(email, marketingKey);
  const rows = await all();
  const anchor = rows.find((r) => r.identifier === hash);
  assert.ok(anchor);
  assert.deepEqual(
    rows
      .filter((r) => r.eventKey === anchor.eventKey)
      .map((r) => r.identifier)
      .toSorted(),
    ["held", hash, await suppressionHmac(moved, marketingKey)].toSorted(),
  );
  await pool.execute("UPDATE egghead_MemberEmailChange SET state='released' WHERE userId='held'");
  const alarms = t.mock.method(console, "error", () => {});
  await saveMarketingOptOut(db, { ...event, email, eventId: "released-mailbox" });
  assert.deepEqual(
    alarms.mock.calls.map((c) => c.arguments),
    [["marketing_identity_mismatch count=1 alert=marketing-identity"]],
  );
  assert.equal((await all()).filter((r) => r.identifier === "held").length, 1);
});

void test("a lift alone never permits marketing mail", async () => {
  const email = "typed-lift@example.invalid";
  const userId = "typed-lift";
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [userId, email]);
  const candidate = { ...noLinks, userId, email };
  assert.equal(await maySendMarketing(candidate), true);
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [
    await suppressionHmac(email, key),
  ]);
  assert.equal(await maySendMarketing(candidate), false);
});

void test("an address block leaves a live member and their profile protected only from their arrival", async () => {
  const email = "lifted-again@example.invalid";
  const hash = await suppressionHmac(email, key);
  await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [hash]);
  await pool.execute(
    "INSERT INTO egghead_User (id,email,createdAt) VALUES ('back',?,'2024-01-01')",
    [email],
  );
  const no = { ...event, email, cioIds: ["profile-back"], contactGuids: ["contact-back"] };
  await saveMarketingOptOut(db, {
    ...no,
    eventId: "before-return",
    refusedAt: new Date("2023-01-01"),
  });
  assert.equal(
    (await all()).some((r) => r.identifier === "profile-back"),
    false,
  );
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'back',?,?,'done','2024-05-01')",
    [await suppressionHmac("else@example.invalid", key), hash],
  );
  await saveMarketingOptOut(db, {
    ...no,
    eventId: "before-arrival",
    refusedAt: new Date("2024-02-01"),
  });
  assert.equal(
    (await all()).some((r) => r.identifier === "profile-back"),
    false,
  );
  await saveMarketingOptOut(db, { ...no, eventId: "after-return" });
  const rows = await all();
  const anchor = rows.find((r) => r.identifier === "back");
  assert.ok(anchor);
  assert.deepEqual(
    rows
      .filter((r) => r.eventKey === anchor.eventKey)
      .map((r) => r.kind)
      .toSorted(),
    ["cio", "contact", "user"],
  );
});

void test("an unusable address leaves the verified account and raises a count-only alarm", async (t) => {
  const warnings = t.mock.method(console, "error", () => {});
  await mapInOrder(["", "no-address"], async (email) => {
    await saveMarketingOptOut(db, {
      ...event,
      eventId: "bad-address-" + email,
      userId: "member",
      email,
      cioIds: ["bad-address-profile"],
    });
  });
  assert.equal((await all()).filter((r) => r.identifier === "bad-address-profile").length, 2);
  await saveMarketingOptOut(db, {
    ...event,
    eventId: "unrelated-user",
    userId: "member",
    email: "elsewhere-2@example.invalid",
  });
  assert.equal(warnings.mock.callCount(), 3);
  for (const call of warnings.mock.calls)
    assert.match(
      String(call.arguments),
      /^marketing_identity_mismatch count=1 alert=marketing-identity$/,
    );
  const saved = await all();
  const events = new Set(
    saved.filter((r) => r.identifier === "bad-address-profile").map((r) => r.eventKey),
  );
  assert.equal(
    saved.filter((r) => events.has(r.eventKey) && r.kind === "user" && r.identifier === "member")
      .length,
    2,
  );
});

void test("a fresh refusal on the same mailbox survives a replay of its earlier yes", async () => {
  const email = "second-no@example.invalid";
  const hash = await suppressionHmac(email, marketingKey);
  const rows = async () => (await all()).filter((r) => r.identifier === hash && !r.endedAt);
  await saveMarketingOptOut(db, { ...event, email, eventId: "address-no-1" });
  const [row] = await rows();
  assert.ok(row);
  const click = { email, rowIds: [row.id], clickId: "address-yes" };
  await endMarketingOptOut(db, click);
  assert.equal((await rows()).length, 0);
  await saveMarketingOptOut(db, { ...event, email, eventId: "address-no-2" });
  await endMarketingOptOut(db, click);
  assert.equal((await rows()).length, 1);
});

void test("signup verifies the account in the same transaction after an unavailable column", async (t) => {
  const alarms = t.mock.method(console, "error", () => {});
  const email = "absent-column@example.invalid";
  await pool.query("ALTER TABLE egghead_MarketingOptOut RENAME COLUMN originalId TO oldField");
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO egghead_User (id,email) VALUES ('column-user',${email})`);
      await copyAtSignup(tx, "column-user", " " + email.toUpperCase() + " ");
    });
    await assert.rejects(
      db.transaction((tx) => copyAtSignup(tx, "rolled-back", email)),
      { errno: 1054, message: "1054" },
    );
    await pool.query("RENAME TABLE egghead_User TO hidden_users");
    try {
      await assert.rejects(
        db.transaction((tx) => copyAtSignup(tx, "column-user", email)),
        { errno: 1146 },
      );
    } finally {
      await pool.query("RENAME TABLE hidden_users TO egghead_User");
    }
    assert.deepEqual(
      alarms.mock.calls.map((c) => String(c.arguments)),
      [
        "marketing_copy_failed count=1 alert=marketing-copy",
        "marketing_copy_aborted errno=1054 alert=marketing-copy-aborted",
        "marketing_copy_aborted errno=1146 alert=marketing-copy-aborted",
      ],
    );
  } finally {
    await pool.query("ALTER TABLE egghead_MarketingOptOut RENAME COLUMN oldField TO originalId");
  }
  await mapInOrder([1213, 1205, 1317], async (errno) => {
    const failure = Object.assign(new Error("private diagnostic"), { errno });
    await assert.rejects(
      db.transaction(async (tx) => {
        t.mock.method(
          tx,
          "execute",
          async () => {
            throw new Error("wrapped query", { cause: failure });
          },
          { times: 1 },
        );
        await copyAtSignup(tx, "column-user", email);
      }),
      (e) => e !== failure && numberOnly(e, errno),
    );
    assert.equal(
      String(alarms.mock.calls.at(-1)?.arguments),
      `marketing_copy_aborted errno=${errno} ${errno === 1317 ? "alert" : "warning"}=marketing-copy-aborted`,
    );
  });
});

void test("a named refusal concurrent with release waits and leaves the next mailbox holder alone", async () => {
  const email = "release-race@example.invalid";
  const userId = "race-leaver";
  const moved = "race-moved@example.invalid";
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [userId, moved]);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'done','2024-01-01')",
    [userId, await suppressionHmac(email, key), await suppressionHmac(moved, key)],
  );
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  try {
    let saving: Promise<void> | undefined;
    await drizzle(a).transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE egghead_MemberEmailChange SET state='released' WHERE userId=${userId}`,
      );
      saving = saveMarketingOptOut(drizzle(b), { ...event, email, userId, eventId: "at-release" });
      await waitForLock(a, b.threadId);
    });
    await saving;
    const old = await suppressionHmac(email, marketingKey);
    assert.equal(
      (await all()).some((r) => r.identifier === old),
      false,
    );
    assert.equal(await maySendMarketing({ ...noLinks, userId, email: moved }), false);
  } finally {
    a.release();
    b.release();
  }
});

function numberOnly(error: unknown, errno: number) {
  assert.ok(error instanceof Error);
  assert.equal(error.message, String(errno));
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), ["errno"]);
  assert.equal(Reflect.get(error, "errno"), errno);
  return true;
}

void test("mailboxes with punctuation and accented letters keep their refusals", async () => {
  await mapInOrder(["r&d@example.com", "élève@example.invalid"], async (email) => {
    await saveMarketingOptOut(db, { ...event, email, eventId: email });
    const hash = await suppressionHmac(email, marketingKey);
    assert.ok((await all()).some((row) => row.identifier === hash));
  });
});

void test("a delayed refusal does not follow a later signup or a member who arrived after it", async (t) => {
  const alarms = t.mock.method(console, "error", () => {});
  await mapInOrder(["signup", "arrival"], async (mode) => {
    const email = mode + "@example.invalid";
    const old = await suppressionHmac(email, key);
    const moved = mode + "-new@example.invalid";
    await pool.execute("INSERT INTO egghead_User (id,email,createdAt) VALUES (?,?,?)", [
      mode,
      moved,
      mode === "signup" ? "2025-01-02" : "2024-01-01",
    ]);
    await pool.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'former',?,?,'released','2024-12-31'),(UUID(),?,?,?,'done','2025-01-03')",
      [
        old,
        await suppressionHmac("other@example.invalid", key),
        mode,
        old,
        await suppressionHmac(moved, key),
      ],
    );
    if (mode === "arrival")
      await pool.execute(
        "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'done','2025-01-02')",
        [mode, await suppressionHmac("start@example.invalid", key), old],
      );
    const before = new Set((await all()).map((row) => row.id));
    await saveMarketingOptOut(db, { ...event, email, eventId: mode, cioIds: ["stray"] });
    assert.deepEqual(
      (await all()).filter((row) => !before.has(row.id)).map((row) => row.identifier),
      [await suppressionHmac(email, marketingKey)],
    );
  });
  assert.deepEqual(
    alarms.mock.calls.map((c) => c.arguments),
    Array(2).fill(["marketing_identity_mismatch count=1 alert=marketing-identity"]),
  );
});

void test("a mailbox refusal waits for the moving member before reading the move", async () => {
  const email = "move-race@example.invalid";
  const moved = "move-finished@example.invalid";
  await pool.execute(
    "INSERT INTO egghead_User (id,email,createdAt) VALUES ('moving',?,'2024-01-01')",
    [email],
  );
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  try {
    await a.beginTransaction();
    await a.execute("UPDATE egghead_User SET email=? WHERE id='moving'", [moved]);
    const saved = saveMarketingOptOut(drizzle(b), { ...event, email, eventId: "while-moving" });
    await waitForLock(a, b.threadId);
    await a.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'moving',?,?,'done','2025-01-02')",
      [await suppressionHmac(email, key), await suppressionHmac(moved, key)],
    );
    await a.commit();
    await saved;
    const rows = await all();
    const anchor = rows.find((r) => r.identifier === "moving");
    assert.ok(anchor);
    assert.deepEqual(
      rows
        .filter((r) => r.eventKey === anchor.eventKey)
        .map((r) => r.identifier)
        .toSorted(),
      [
        "moving",
        await suppressionHmac(email, marketingKey),
        await suppressionHmac(moved, marketingKey),
      ].toSorted(),
    );
  } finally {
    await a.rollback();
    a.release();
    b.release();
  }
});

void test("an address-only refusal retries when a release changes the move while it waits", async (t) => {
  const alarms = t.mock.method(console, "error", () => {});
  const email = "pending-release@example.invalid";
  const moved = "after-release@example.invalid";
  const userId = "leaving";
  await pool.execute("INSERT INTO egghead_User (id,email,createdAt) VALUES (?,?,'2024-01-01')", [
    userId,
    moved,
  ]);
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),?,?,?,'done','2025-01-02')",
    [userId, await suppressionHmac(email, key), await suppressionHmac(moved, key)],
  );
  const before = new Set((await all()).map((row) => row.id));
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  try {
    await a.beginTransaction();
    await a.execute("SELECT id FROM egghead_User WHERE id=? FOR UPDATE", [userId]);
    const saving = saveMarketingOptOut(drizzle(b), {
      ...event,
      email,
      eventId: "release-during-save",
    });
    await waitForLock(a, b.threadId);
    await a.execute("UPDATE egghead_MemberEmailChange SET state='released' WHERE userId=?", [
      userId,
    ]);
    await a.commit();
    await saving;
    assert.deepEqual(
      (await all())
        .filter((row) => !before.has(row.id))
        .map((row) => row.identifier)
        .toSorted(),
      [userId, await suppressionHmac(moved, marketingKey)].toSorted(),
    );
    assert.equal(alarms.mock.callCount(), 0);
  } finally {
    await a.rollback();
    a.release();
    b.release();
  }
});

void test("a deadlock retries a save three times at most and alerts only on exhaustion", async (t) => {
  const alarms = t.mock.method(console, "error", () => {});
  const connection = await pool.getConnection();
  try {
    const session = drizzle(connection);
    await connection.query(`CREATE TRIGGER test_refusal BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW
      BEGIN
        SET @tries = @tries + 1;
        IF @tries <= @failures THEN
          SIGNAL SQLSTATE '45000' SET MYSQL_ERRNO = @failure, MESSAGE_TEXT = 'private query';
        END IF;
      END`);
    await mapInOrder(
      [
        [1213, 3, 4],
        [1213, 4, 4],
        [1205, 1, 1],
      ],
      async ([errno, failures, attempts]) => {
        assert.ok(errno);
        await connection.query("SET @tries=0, @failures=?, @failure=?", [failures, errno]);
        const save = saveMarketingOptOut(session, {
          ...event,
          email: "retry@example.invalid",
          eventId: "retry-" + errno + "-" + failures,
        });
        if (failures === 3) await save;
        else await assert.rejects(save, (e) => numberOnly(e, errno));
        const [rows] = await connection.query("SELECT @tries AS attempts");
        assert.deepEqual(rows, [{ attempts }]);
        assert.deepEqual(
          alarms.mock.calls.map((call) => call.arguments),
          failures === 4 ? [["marketing_save_failed count=1 alert=marketing-save"]] : [],
        );
        alarms.mock.resetCalls();
      },
    );
  } finally {
    await connection.query("DROP TRIGGER IF EXISTS test_refusal");
    connection.release();
  }
  const hash = await suppressionHmac("retry@example.invalid", marketingKey);
  assert.equal((await all()).filter((r) => r.identifier === hash).length, 1);
  await pool.query("RENAME TABLE egghead_User TO offline");
  try {
    await assert.rejects(saveMarketingOptOut(db, { ...event, email: person.email }), (e) =>
      numberOnly(e, 1146),
    );
    assert.equal(await maySendMarketing(person), false);
  } finally {
    await pool.query("RENAME TABLE offline TO egghead_User");
  }
});

void test("delivery schema preserves the list and current writes through rollback", async () => {
  const migration = ddl("marketing/migrations/0002-marketing-delivery.sql");
  const [apply, undo] = migration.split("-- Rollback SQL");
  assert.ok(apply && undo);
  const execute = async (source: string) => {
    const statements = source
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.equal(statements.length, 2);
    await mapInOrder(statements, (statement) => pool.query(statement));
  };
  const list = () => db.select().from(marketingOptOut).orderBy(marketingOptOut.id);
  const before = await list();
  assert.ok(before.some((r) => r.kind === "key"));
  assert.ok(before.some((r) => r.endedAt));
  await execute(apply.replace(/^--.*$/gm, ""));
  assert.deepEqual(await list(), before);
  const [columns] = await pool.query(`SELECT COLUMN_NAME AS field, COLUMN_TYPE AS type,
      IS_NULLABLE AS nullable, COLLATION_NAME AS collationName
    FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND
      (TABLE_NAME = 'egghead_MarketingSavedChoice' OR
       (TABLE_NAME = 'egghead_MarketingOptOut' AND COLUMN_NAME = 'endConfirmedAt'))
    ORDER BY TABLE_NAME, ORDINAL_POSITION`);
  assert.deepEqual(columns, [
    { field: "endConfirmedAt", type: "datetime(3)", nullable: "YES", collationName: null },
    { field: "cioId", type: "varchar(255)", nullable: "NO", collationName: "ascii_bin" },
    { field: "choices", type: "json", nullable: "NO", collationName: null },
    { field: "readAt", type: "datetime(3)", nullable: "NO", collationName: null },
    { field: "refusalId", type: "char(36)", nullable: "NO", collationName: "ascii_bin" },
  ]);

  const indexes = async () => {
    const [rows] = await pool.query(`SELECT INDEX_NAME AS name,
      GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
      FROM information_schema.statistics WHERE TABLE_SCHEMA = DATABASE()
      AND ((TABLE_NAME = 'egghead_MarketingOptOut'
        AND INDEX_NAME IN ('MarketingOptOut_ended', 'MarketingOptOut_refused'))
        OR TABLE_NAME = 'egghead_MarketingSavedChoice')
      GROUP BY INDEX_NAME ORDER BY INDEX_NAME`);
    return rows;
  };
  assert.deepEqual(await indexes(), [
    { name: "MarketingOptOut_ended", cols: "endedAt,id" },
    { name: "MarketingOptOut_refused", cols: "refusedAt,id" },
    { name: "MarketingSavedChoice_refusal", cols: "refusalId" },
    { name: "PRIMARY", cols: "cioId" },
  ]);
  const write = (eventId: string) =>
    saveMarketingOptOut(db, { ...event, eventId, cioIds: [eventId] });
  await write("schema-active");
  const updated = await list();
  const row = updated.find((r) => r.identifier === "schema-active");
  assert.ok(row);
  const [counts] = await pool.query(
    "SELECT COUNT(endConfirmedAt) AS confirmations FROM egghead_MarketingOptOut",
  );
  assert.deepEqual(counts, [{ confirmations: 0 }]);
  const choices = { topics: { topic_5: false }, channels: { email: true } };
  const snapshot = (profile: string) =>
    pool.execute(
      "INSERT INTO egghead_MarketingSavedChoice (cioId,choices,readAt,refusalId) VALUES (?,?,?,?)",
      [profile, JSON.stringify(choices), "2025-01-02 03:04:05.678", row.id],
    );
  await snapshot("Profile");
  await snapshot("profile");
  await assert.rejects(snapshot("Profile"), { code: "ER_DUP_ENTRY" });
  const [saved] = await pool.query(`SELECT choices, MICROSECOND(readAt) AS micros, refusalId
    FROM egghead_MarketingSavedChoice WHERE cioId = 'Profile'`);
  assert.deepEqual(saved, [{ choices, micros: 678000, refusalId: row.id }]);

  await pool.execute("DELETE FROM egghead_MarketingSavedChoice WHERE refusalId = ?", [row.id]);
  await execute(undo.replace(/^-- /gm, ""));
  assert.deepEqual(await indexes(), []);
  assert.deepEqual(await list(), updated);
  await assert.rejects(pool.query("SELECT 1 FROM egghead_MarketingSavedChoice"), {
    code: "ER_NO_SUCH_TABLE",
  });
  await assert.rejects(pool.query("SELECT endConfirmedAt FROM egghead_MarketingOptOut"), {
    code: "ER_BAD_FIELD_ERROR",
  });
  await write("schema-removed");
  assert.ok((await list()).some((r) => r.identifier === "schema-removed"));
});
