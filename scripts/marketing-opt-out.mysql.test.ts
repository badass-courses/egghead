import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { z } from "zod";
import { identifyCustomerIo } from "../apps/web/src/coursebuilder/customer-io";
import {
  assertLocalDockerDatabaseUrl,
  closeEggheadMysqlPool,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import { marketingOptOut } from "../apps/web/src/db/marketing-opt-out";
import { copyAddressRefusals } from "../apps/web/src/marketing/copy";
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
const all = () => db.select().from(marketingOptOut);
const event = {
  source: "synthetic",
  eventId: "first",
  refusedAt: new Date("2025-01-01T00:00:00Z"),
};
const ddl = (file: string) =>
  readFileSync(new URL("../apps/web/src/" + file, import.meta.url), "utf8");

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
    "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE)",
  );
  await pool.execute("INSERT INTO egghead_User VALUES (?, ?)", [person.userId, person.email]);
  await pool.query(ddl("signup/migrations/0004-member-email-change.sql"));
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = marketingKey;
  process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] = "true";
  assert.equal(await maySendMarketing(person), false);
  await pool.query(ddl("marketing/migrations/0001-marketing-opt-out.sql"));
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
  assert.equal(warnings.mock.callCount(), 12);
  for (const { arguments: args } of warnings.mock.calls)
    assert.match(String(args), /^marketing_refused count=1 alert=marketing-[a-z-]+$/);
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
  assert.equal(await maySendMarketing(person), true);
  assert.doesNotMatch(JSON.stringify(await all()), /@/);
  await assert.rejects(saveMarketingOptOut(db, { ...event, email: " " }));
});

void test("a named refusal blocks the shared mailbox without following its next holder", async () => {
  const ann = { ...noLinks, userId: "ann", email: "shared@example.invalid" };
  const bob = { ...noLinks, userId: "bob", email: ann.email };
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [ann.userId, ann.email]);
  const no = { ...event, ...ann, eventId: "shared" };
  await saveMarketingOptOut(db, no);
  await pool.execute("UPDATE egghead_User SET email='new@example.invalid' WHERE id='ann'");
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [bob.userId, bob.email]);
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
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [current.userId, current.email]);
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

void test("two connections race an older confirmation against a new refusal", async () => {
  const account = { ...noLinks, userId: "racing", email: "race@example.invalid" };
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [account.userId, account.email]);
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
      const deadline = Date.now() + 5000;
      const waitForLock = async (): Promise<void> => {
        const [waiting] = await a.execute(
          "SELECT 1 FROM information_schema.innodb_trx WHERE trx_mysql_thread_id=? AND trx_state='LOCK WAIT'",
          [b.threadId],
        );
        if (Array.isArray(waiting) && waiting.length) return;
        if (Date.now() > deadline) assert.fail("Expected a competing lock");
        await new Promise((resolve) => setTimeout(resolve, 100));
        return waitForLock();
      };
      await waitForLock();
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

void test("a fresh click at a released address protects that mailbox, an earlier event does not", async () => {
  const email = "released@example.invalid";
  const userId = "previous";
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [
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
  assert.equal((await all()).filter((r) => r.identifier === hash && !r.endedAt).length, 1);
});

void test("a block on a different account cannot discard a recipient's refusal", async () => {
  const userId = "blocked";
  const email = "valid-recipient@example.invalid";
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [userId, "gone@example.invalid"]);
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
    /identity required/,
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
  await assert.rejects(
    saveMarketingOptOut(db, { ...refusal, eventId: "no-identity" }),
    /identity required/,
  );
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
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [member.userId, member.email]);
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
    "INSERT INTO egghead_User VALUES (?,?),('later-holder','later@example.invalid')",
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
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [userId, email]);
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
