import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import { ne } from "drizzle-orm";
import mysql from "mysql2/promise";
import { z } from "zod";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { markerRow } from "../apps/web/src/marketing/marker";
import { recoveryPage } from "../apps/web/src/marketing/delivery-recovery";
import { parseReport } from "../apps/web/src/marketing/report";
import { saveReport } from "../apps/web/src/marketing/report-save";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { privateScratchRoot } from "./private-scratch";
import { runResume } from "./marketing-resume";
import { runMarketing } from "./marketing-cli";
import { liftColumns, suppressionTable } from "./marketing-lift-fixture";
import { useSiteLogins } from "./marketing-logins";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = z.string().parse(process.env["MARKETING_MYSQL_URL"]);
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const root = await mysql.createConnection(url);
await root.query("CREATE DATABASE marketing_resume_test");
await root.end();
const raw = new URL("/marketing_resume_test", url).href;
const pool = mysql.createPool({ uri: raw, multipleStatements: true, timezone: "Z" });
await useSiteLogins(pool, raw);
const db = drizzle(pool);
const dir = await mkdtemp(join(await privateScratchRoot(), "resume-"));
const file = join(dir, "request");
after(async () => {
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
const key = "marketing-synthetic",
  block = "erasure-synthetic";
const email = "person@example.invalid",
  contact = "co_123456789abcd",
  profile = "privateprofile";
const address = await suppressionHmac(email, key);
const now = Date.now(),
  requestedAt = new Date(now - 60000),
  refusedAt = new Date(now - 120000);
const request = {
  userId: "member",
  email,
  verified: true,
  front: "cnv_synthetic",
  requestedAt: requestedAt.toISOString(),
  contacts: [contact],
  profiles: [profile],
};
const choices = { channels: { email: true }, topics: { topic_5: "false", topic_6: true } };
const input = (overrides: object = {}) =>
  writeFile(file, JSON.stringify({ ...request, ...overrides }), { mode: 0o600 });
const rows = () => db.select().from(stops).where(ne(stops.kind, "key")).orderBy(stops.id);
const run = async (...args: string[]) => {
  const lines: string[] = [];
  const exit = await runResume(["--file", file, ...args], (text) => lines.push(text));
  const logged = lines.join("");
  assert.doesNotMatch(logged, /member|privateprofile|cnv_|co_123|@|topic_|SELECT|synthetic|mysql:/);
  const result = z
    .object({
      plan: z.string().optional(),
      code: z.string().optional(),
      changed: z.number().optional(),
      byHand: z.number().optional(),
      ask: z.number().optional(),
    })
    .parse(JSON.parse(logged));
  return { exit, ...result };
};
const plan = async (...args: string[]) => {
  const p = await run(...args);
  assert.equal(p.exit, 0, p.code);
  return z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(p.plan);
};
const apply = (digest: string, ...args: string[]) => run(...args, "--apply", "--plan", digest);
const verify = (digest: string, path = join(dir, randomUUID())) =>
  run("--read-back", "--plan", digest, "--output", path);
const ddl = async (name: string) => pool.query(await readFile("apps/web/src/" + name, "utf8"));
await ddl("marketing/migrations/0001-marketing-opt-out.sql");
await ddl("marketing/migrations/0002-marketing-delivery.sql");
await ddl("marketing/migrations/0003-marketing-delivered.sql");
await ddl("signup/migrations/0004-member-email-change.sql");
await pool.query(`CREATE TABLE egghead_LegacyIdentityIndexLock(id INT PRIMARY KEY,suppressionKeyFingerprint CHAR(64));
CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY,email VARCHAR(255) UNIQUE,legacyContactId VARCHAR(255),legacyRailsUserId VARCHAR(255),createdAt DATETIME(3))`);
await pool.query(suppressionTable);
await pool.query(liftColumns);
await pool.execute("INSERT INTO egghead_LegacyIdentityIndexLock VALUES(1,?)", [
  await suppressionKeyFingerprint(block),
]);
beforeEach(async () => {
  Object.assign(process.env, {
    MARKETING_WRITER_DATABASE_URL: raw,
    MARKETING_READER_DATABASE_URL: raw,
    EGGHEAD_MARKETING_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: block,
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_DELIVERY: "false",
    EGGHEAD_MARKETING_CIO_REPORTS: "true",
  });
  await pool.query(
    "DELETE FROM egghead_MarketingSavedChoice; DELETE FROM egghead_MarketingOptOut; DELETE FROM egghead_User; DELETE FROM egghead_ErasureSuppression; DELETE FROM egghead_MemberEmailChange",
  );
  await pool.execute("INSERT INTO egghead_User VALUES ('member',?,?,'1','2020-01-01')", [
    email,
    contact,
  ]);
  await pool.execute("INSERT INTO egghead_ErasureSuppression(hmac,source) VALUES (?,'fixture')", [
    "a".repeat(64),
  ]);
  await db.insert(stops).values(markerRow(key));
  const original = { eventKey: "page", refusedAt, source: "mail-page" };
  await db.insert(stops).values([
    { ...original, id: "account", kind: "user", identifier: "member" },
    { ...original, id: "mailbox", kind: "address", identifier: address },
    { ...original, id: "contact", eventKey: "separate", kind: "contact", identifier: contact },
    { ...original, id: "profile", kind: "cio", identifier: profile, source: "customerio-link" },
    { ...original, id: "bystander", eventKey: "unrelated", kind: "contact", identifier: "other" },
  ]);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET deliveredAt=refusedAt WHERE kind IN ('user','contact')",
  );
  await pool.execute("INSERT INTO egghead_MarketingSavedChoice VALUES(?,?,?,'account')", [
    profile,
    JSON.stringify(choices),
    refusedAt,
  ]);
  await input();
});

void test("a plan never writes, readback is private, and undo restores the same refusals and times", async () => {
  const before = await rows();
  const digest = await plan();
  assert.deepEqual(await rows(), before);
  assert.notEqual((await verify(digest)).exit, 0);
  assert.equal((await apply(digest)).changed, 4);
  const saved = await rows();
  assert.deepEqual(
    saved.filter((r) => !r.endedAt).map((r) => r.id),
    ["bystander"],
  );
  assert.ok(
    saved
      .filter((r) => r.endedAt)
      .every(
        (r) =>
          r.endReason === "support" &&
          r.endedAt?.getTime() === requestedAt.getTime() &&
          r.endingKey?.length === 64,
      ),
  );
  assert.notEqual((await apply(digest)).exit, 0);
  assert.notEqual((await verify(digest, "")).exit, 0);
  const output = join(dir, "private");
  assert.equal((await verify(digest, output)).exit, 0);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
    profiles: [{ cioId: profile, unsubscribed: false, choices }],
  });
  assert.notEqual((await verify(digest, output)).exit, 0);
  assert.notEqual((await apply(digest, "--undo")).exit, 0);
  assert.equal((await apply(await plan("--undo"), "--undo")).changed, 4);
  assert.deepEqual(await rows(), before);
  assert.equal((await run("--undo")).code, "NOTHING_TO_CHANGE");
});

async function throughReadback() {
  const digest = await plan();
  const output = join(dir, randomUUID());
  assert.equal((await apply(digest)).exit, 0);
  const result = await verify(digest, output);
  assert.equal(result.exit, 0, result.code);
  const guide: unknown = JSON.parse(await readFile(output, "utf8"));
  return guide;
}

for (const account of [true, false]) {
  for (const source of ["import", "page without choices", "page with choices"]) {
    void test(source + " through readback, account " + account, async () => {
      if (!account) {
        await pool.query(
          "DELETE FROM egghead_User; DELETE FROM egghead_MarketingOptOut WHERE id IN ('account','mailbox'); UPDATE egghead_MarketingOptOut SET eventKey='separate' WHERE id='profile'; UPDATE egghead_MarketingSavedChoice SET refusalId='contact'",
        );
        await input({ userId: undefined, contactId: contact });
      }
      if (source === "import")
        await pool.query(
          "UPDATE egghead_MarketingOptOut SET source='customerio',deliveredAt=NULL WHERE kind<>'key'",
        );
      if (source !== "page with choices")
        await pool.query("DELETE FROM egghead_MarketingSavedChoice");
      const before = await rows();
      const preview = await run();
      assert.deepEqual(await rows(), before);
      assert.deepEqual(await throughReadback(), {
        profiles: [
          {
            cioId: profile,
            unsubscribed: false,
            choices: source === "page with choices" ? choices : "leave as they are",
            ...(source === "page without choices"
              ? { refusalIds: [account ? "account" : "contact"] }
              : {}),
          },
        ],
      });
      assert.equal(preview.byHand, account ? 0 : 2);
      assert.deepEqual(
        (await rows()).filter((r) => !r.endedAt).map((r) => r.id),
        ["bystander"],
      );
    });
  }
}

void test("a verified empty search needs neither contact nor profile", async () => {
  await pool.query(
    "UPDATE egghead_User SET legacyContactId=NULL; DELETE FROM egghead_MarketingOptOut WHERE kind IN ('contact','cio'); DELETE FROM egghead_MarketingSavedChoice",
  );
  await input({ contacts: [], profiles: [] });
  const preview = await run();
  assert.equal(preview.byHand, 0);
  assert.equal(preview.ask, 0);
  assert.deepEqual(await throughReadback(), { profiles: [] });
  assert.ok((await rows()).every((r) => r.endReason === "support"));
});

async function addressOnly() {
  await pool.query(
    "DELETE FROM egghead_User; DELETE FROM egghead_MarketingSavedChoice; DELETE FROM egghead_MarketingOptOut WHERE id IN ('account','contact','profile'); UPDATE egghead_MarketingOptOut SET source='kit' WHERE id='mailbox'",
  );
  await input({ userId: undefined, contacts: [], profiles: [] });
}

void test("a verified mailbox alone can resume its original address refusal and undo it", async () => {
  await addressOnly();
  const before = await rows();
  assert.equal((await run()).byHand, 0);
  assert.deepEqual(await throughReadback(), { profiles: [] });
  assert.deepEqual(
    (await rows()).filter((r) => r.endedAt).map((r) => r.id),
    ["mailbox"],
  );
  assert.equal((await apply(await plan("--undo"), "--undo")).changed, 1);
  assert.deepEqual(await rows(), before);
});

void test("a verified address needs its own original refusal", async () => {
  await addressOnly();
  await input({ userId: undefined, email: "other@example.invalid", contacts: [], profiles: [] });
  assert.equal((await run()).code, "ADDRESS_UNPROVEN");
  await pool.query("UPDATE egghead_MarketingOptOut SET originalId='copy' WHERE id='mailbox'");
  await input({ userId: undefined, contacts: [], profiles: [] });
  assert.equal((await run()).code, "ADDRESS_UNPROVEN");
});

void test("an account created after the address preview stops apply", async () => {
  await addressOnly();
  const digest = await plan();
  const other = await mysql.createConnection(raw);
  try {
    await other.execute("INSERT INTO egghead_User VALUES ('new',?,NULL,NULL,UTC_TIMESTAMP(3))", [
      email,
    ]);
  } finally {
    await other.end();
  }
  assert.notEqual((await apply(digest)).exit, 0);
  assert.ok((await rows()).every((r) => !r.endedAt));
});

for (const contactId of [contact, undefined]) {
  void test(
    "an existing account requires its ID even with " + (contactId ? "a contact" : "an address"),
    async () => {
      await input({ userId: undefined, contactId });
      assert.equal((await run()).code, "MEMBER_REQUIRED");
    },
  );
}

void test("a listed profile with no local row needs a second check before the provider edit", async () => {
  await addressOnly();
  await input({ userId: undefined, contacts: [] });
  assert.equal((await run()).byHand, 1);
  assert.deepEqual(await throughReadback(), {
    profiles: [{ cioId: profile, unsubscribed: false, choices: "leave as they are" }],
  });
});

void test("count each unproven contact once, including one with no row, and accept the member's own contact", async () => {
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE id='contact'");
  await input({ contacts: [contact, "co_123456789abce"] });
  assert.equal((await run()).byHand, 1);
  await db.insert(stops).values(
    ["first", "second"].map((eventKey) => ({
      id: eventKey,
      eventKey,
      kind: "contact" as const,
      identifier: "co_123456789abce",
      source: "customerio",
      refusedAt,
    })),
  );
  assert.equal((await run()).byHand, 1);
  assert.deepEqual(await throughReadback(), {
    profiles: [{ cioId: profile, unsubscribed: false, choices }],
  });
});

void test("a contact without an account and a profile without a row both need a second check", async () => {
  await pool.query(
    "DELETE FROM egghead_User; DELETE FROM egghead_MarketingOptOut WHERE eventKey='page'; DELETE FROM egghead_MarketingSavedChoice; UPDATE egghead_MarketingOptOut SET source='customerio',deliveredAt=NULL WHERE id='contact'",
  );
  await input({ userId: undefined, contactId: contact });
  assert.equal((await run()).byHand, 2);
  assert.deepEqual(await throughReadback(), {
    profiles: [{ cioId: profile, unsubscribed: false, choices: "leave as they are" }],
  });
});

void test("readback requires every planned row to have ended", async () => {
  const digest = await plan();
  assert.equal((await apply(digest)).changed, 4);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt=NULL,endReason=NULL,endingKey=NULL WHERE id='mailbox'",
  );
  assert.notEqual((await verify(digest)).exit, 0);
});

void test("an open Support stop requires fresh choices for every profile, even with saved choices", async () => {
  await input({ profiles: [profile, "second", "third"] });
  await db.insert(stops).values({
    id: "manual",
    eventKey: "manual",
    kind: "address",
    identifier: address,
    source: "support",
    refusedAt,
  });
  assert.equal((await run()).ask, 3);
  assert.deepEqual(await throughReadback(), {
    profiles: [
      { cioId: profile, unsubscribed: false, choices: "ask the person" },
      { cioId: "second", unsubscribed: false, choices: "ask the person" },
      { cioId: "third", unsubscribed: false, choices: "ask the person" },
    ],
  });
});

void test("a later request never reuses a previous cycle's choices", async () => {
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt=refusedAt,endReason='support',endingKey='earlier' WHERE eventKey='page'",
  );
  const before = await rows();
  assert.equal((await run()).ask, 1);
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await throughReadback(), {
    profiles: [{ cioId: profile, unsubscribed: false, choices: "ask the person" }],
  });
});

void test("choices saved after the request require a fresh confirmation", async () => {
  await pool.execute("UPDATE egghead_MarketingSavedChoice SET readAt=?", [new Date(now)]);
  assert.equal((await run()).code, "CHOICES_UNKNOWN");
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("on day 31 preview and apply refuse but readback and undo still work", async (t) => {
  const before = await rows();
  const digest = await plan();
  assert.equal((await apply(digest)).changed, 4);
  t.mock.method(Date, "now", () => now + 31 * 86400000);
  assert.equal((await run()).code, "REQUEST_TIME");
  assert.equal((await apply(digest)).code, "REQUEST_TIME");
  assert.equal((await verify(digest)).exit, 0);
  assert.equal((await apply(await plan("--undo"), "--undo")).changed, 4);
  assert.deepEqual(await rows(), before);
});

for (const delta of [0, 1]) {
  void test("a refusal at or after the request stays in force, offset " + delta, async () => {
    const digest = await plan();
    const other = await mysql.createConnection(raw);
    try {
      await drizzle(other)
        .insert(stops)
        .values({
          id: "new",
          eventKey: "later",
          kind: "contact",
          identifier: contact,
          source: "old-mail-contact",
          refusedAt: new Date(requestedAt.getTime() + delta),
        });
    } finally {
      await other.end();
    }
    assert.equal((await apply(digest)).code, "NEWER_REFUSAL");
    assert.ok((await rows()).every((r) => !r.endedAt));
    assert.equal((await run()).code, "NEWER_REFUSAL");
    assert.equal((await rows()).find((r) => r.id === "new")?.endedAt, null);
  });
}

void test("recovery skips ended work. A new report after Support still stops mail", async () => {
  const digest = await plan();
  assert.equal((await apply(digest)).exit, 0);
  process.env["EGGHEAD_MARKETING_DELIVERY"] = "true";
  assert.deepEqual((await recoveryPage(db, Date.now(), false)).ids, []);
  process.env["EGGHEAD_MARKETING_DELIVERY"] = "false";
  const report = (time: Date) =>
    parseReport(
      Buffer.from(
        JSON.stringify({
          metric: "unsubscribed",
          data: { recipient: email, customer_id: contact },
          timestamp: Math.floor(time.getTime() / 1000),
        }),
      ),
    );
  assert.equal(await saveReport(db, report(refusedAt)), "superseded");
  assert.equal(await saveReport(db, report(new Date())), "saved");
  assert.notEqual((await verify(digest)).exit, 0);
  assert.equal((await rows()).filter((r) => !r.endedAt && r.kind === "contact").length, 2);
});

void test("comparison recognizes a Support request separately from a click", async () => {
  assert.equal((await apply(await plan())).exit, 0);
  const path = join(dir, "comparison");
  await writeFile(
    path,
    JSON.stringify({ source: "rails-opt-out", eventId: "old", railsUserId: "1", email, refusedAt }),
    { mode: 0o600 },
  );
  const lines: string[] = [];
  assert.equal(
    await runMarketing(["compare", "--file", path, "--differences", path + ".diff"], (s) =>
      lines.push(s),
    ),
    0,
  );
  assert.equal(JSON.parse(lines.join("")).people.support, 1);
});

for (const [name, change] of Object.entries({
  missing: () => pool.query("DELETE FROM egghead_User"),
  shared: () =>
    pool.execute(
      "INSERT INTO egghead_User VALUES ('other','other@example.invalid',?,'2','2020-01-01')",
      [contact],
    ),
  conflict: () =>
    pool.query(
      "UPDATE egghead_MarketingOptOut SET eventKey='separate',kind='user' WHERE id='bystander'",
    ),
  blocked: async () =>
    pool.execute(
      "INSERT INTO egghead_ErasureSuppression(hmac,source) VALUES (?,'support_do_not_contact')",
      [await suppressionHmac(email, block)],
    ),
  lifted: async () =>
    pool.execute(
      "INSERT INTO egghead_ErasureSuppression(hmac,source,liftedAt) VALUES (?,'fixture',NOW())",
      [await suppressionHmac(email, block)],
    ),
  delivery: () =>
    pool.query("UPDATE egghead_MarketingOptOut SET deliveredAt=NULL WHERE id='contact'"),
  report: () =>
    pool.query(
      "UPDATE egghead_MarketingOptOut SET source='customerio-webhook',deliveredAt=NULL WHERE eventKey='page'",
    ),
  move: async () =>
    pool.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES('move','member',?,?,'done')",
      ["b".repeat(64), await suppressionHmac(email, block)],
    ),
  unlisted: () => input({ profiles: [] }),
  unrelatedChoice: () =>
    pool.query("UPDATE egghead_MarketingSavedChoice SET refusalId='bystander'"),
  multiple: () => input({ contactId: contact }),
  stale: () => pool.query("UPDATE egghead_User SET createdAt=UTC_TIMESTAMP(3)"),
  identity: () => input({ email: "different@example.invalid" }),
  unchecked: () => input({ verified: false }),
  future: () => input({ requestedAt: new Date(now + 86400000) }),
  expired: () => input({ requestedAt: new Date(now - 31 * 86400000) }),
  malformed: () => input({ profiles: ["bad@id"] }),
}))
  void test("refuses " + name + " without changing the list", async () => {
    await change();
    const before = await rows();
    assert.equal((await run()).exit, 2);
    assert.deepEqual(await rows(), before);
  });

void test("unrecognized settings stop preview and apply before any local change", async () => {
  const digest = await plan();
  await pool.execute("UPDATE egghead_MarketingSavedChoice SET choices=?", [
    JSON.stringify({ ...choices, other: true }),
  ]);
  assert.equal((await run()).code, "CHOICES_UNKNOWN");
  assert.notEqual((await apply(digest)).exit, 0);
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("a preference saved for a different event stops preview", async () => {
  await pool.query("UPDATE egghead_MarketingSavedChoice SET refusalId='contact'");
  assert.equal((await run()).code, "CHOICES_UNKNOWN");
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("a new older refusal, even on another connection, needs a fresh plan", async () => {
  const digest = await plan();
  await db.insert(stops).values({
    id: "late",
    eventKey: "late",
    kind: "address",
    identifier: address,
    source: "site",
    refusedAt,
  });
  assert.equal((await apply(digest)).code, "PLAN_CHANGED");
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("the operator login is required, even to plan. Read-only mode blocks apply", async () => {
  const digest = await plan();
  delete process.env["MARKETING_WRITER_DATABASE_URL"];
  assert.equal((await run()).code, "CONFIGURATION");
  process.env["MARKETING_WRITER_DATABASE_URL"] = raw;
  process.env["EGGHEAD_DB_READ_ONLY"] = "true";
  try {
    assert.equal((await apply(digest)).code, "READ_ONLY");
  } finally {
    delete process.env["EGGHEAD_DB_READ_ONLY"];
  }
});

void test("a plan cannot be used with the site's list login or a different database", async () => {
  const digest = await plan();
  process.env["MARKETING_WRITER_DATABASE_URL"] = z
    .string()
    .parse(process.env["MARKETING_LIST_DATABASE_URL"]);
  assert.equal((await run()).code, "OPERATOR_REQUIRED");
  assert.equal((await apply(digest)).code, "OPERATOR_REQUIRED");
  process.env["MARKETING_WRITER_DATABASE_URL"] = url;
  assert.notEqual((await apply(digest)).exit, 0);
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("a signup copy alone cannot prove the contact belongs to this member", async () => {
  await pool.query(
    "UPDATE egghead_User SET legacyContactId=NULL; DELETE FROM egghead_MarketingSavedChoice; UPDATE egghead_MarketingOptOut SET originalId='contact',eventKey='separate' WHERE id='account'",
  );
  assert.equal((await run()).byHand, 1);
});

void test("reports only need completion on the first original. An undo leaves a later stop alone", async () => {
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET source='customerio-webhook' WHERE id IN ('account','mailbox')",
  );
  const digest = await plan();
  assert.equal((await apply(digest)).changed, 4);
  const firstUndo = await plan("--undo");
  await db.insert(stops).values({
    id: "again",
    eventKey: "again",
    kind: "address",
    identifier: address,
    source: "site",
    refusedAt: requestedAt,
  });
  assert.equal((await apply(firstUndo, "--undo")).code, "PLAN_CHANGED");
  assert.equal((await apply(await plan("--undo"), "--undo")).changed, 4);
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("without a member a verified Support request covers only older entries", async () => {
  await pool.query(
    "DELETE FROM egghead_User; DELETE FROM egghead_MarketingOptOut WHERE id='account'; DELETE FROM egghead_MarketingSavedChoice",
  );
  await input({ contactId: contact, userId: undefined });
  assert.equal((await apply(await plan())).changed, 3);
  const compare = async (at: Date) => {
    const path = join(dir, randomUUID());
    await writeFile(
      path,
      JSON.stringify({
        source: "customerio",
        eventId: "old",
        email,
        contactId: contact,
        cioId: profile,
        refusedAt: at,
      }),
      { mode: 0o600 },
    );
    const lines: string[] = [];
    const exit = await runMarketing(
      ["compare", "--file", path, "--differences", path + ".diff"],
      (s) => lines.push(s),
    );
    return { exit, support: JSON.parse(lines.join("")).people.support };
  };
  assert.deepEqual(await compare(refusedAt), { exit: 0, support: 1 });
  assert.deepEqual(await compare(requestedAt), { exit: 1, support: 0 });
});

void test("flags cannot turn a preview or private readback into a write", async () => {
  const digest = await plan();
  assert.equal((await run("--apply")).code, "ARGUMENTS");
  assert.equal((await apply(digest, "--apply")).code, "ARGUMENTS");
  assert.equal(
    (await apply(digest, "--read-back", "--output", join(dir, randomUUID()))).code,
    "ARGUMENTS",
  );
  assert.ok((await rows()).every((r) => !r.endedAt));
});

void test("the plan pins the request, verified person and saved preferences", async () => {
  const digest = await plan();
  await input({ front: "cnv_another" });
  assert.equal((await apply(digest)).code, "PLAN_CHANGED");
  await input();
  await pool.query("UPDATE egghead_MarketingSavedChoice SET choices='{}'");
  assert.equal((await apply(digest)).code, "PLAN_CHANGED");
  assert.ok((await rows()).every((r) => !r.endedAt));
});
