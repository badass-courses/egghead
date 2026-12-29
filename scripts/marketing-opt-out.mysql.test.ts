import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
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
  process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] = "true";
  await copyAddressRefusals(db, person.userId, person.email);
  await saveMarketingOptOut(db, { ...event, ...person });
  await endMarketingOptOut(db, { email: person.email, rowIds: ["unknown"], clickId: "off" });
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
  const ann = { userId: "ann", email: "shared@example.invalid" };
  const bob = { userId: "bob", email: ann.email };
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
  const current = { userId: "leaver", email: "now@example.invalid" };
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
  const account = { userId: "racing", email: "race@example.invalid" };
  await pool.execute("INSERT INTO egghead_User VALUES (?,?)", [account.userId, account.email]);
  await saveMarketingOptOut(db, { ...event, userId: account.userId, eventId: "before" });
  const first = (await all()).find((r) => r.identifier === account.userId);
  assert.ok(first);
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  try {
    await Promise.all([
      endMarketingOptOut(drizzle(a), {
        userId: account.userId,
        clickId: "yes",
        rowIds: [first.id],
      }),
      saveMarketingOptOut(drizzle(b), {
        ...event,
        userId: account.userId,
        eventId: "after",
        refusedAt: new Date(),
      }),
    ]);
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
