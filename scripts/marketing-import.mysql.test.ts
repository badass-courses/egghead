import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { z } from "zod";
import { closeEggheadDatabase } from "../apps/web/src/db/adapter";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";
import { marketingOptOut } from "../apps/web/src/db/marketing-opt-out";
import { markerRow } from "../apps/web/src/marketing/marker";
import { deliverySources } from "../apps/web/src/marketing/delivery";
import { maySendMarketing, saveMarketingOptOut } from "../apps/web/src/marketing/opt-out";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { sequence } from "./erasure-cb-sequence";
import { privateScratchRoot } from "./private-scratch";
import { runMarketing } from "./marketing-cli";
import { useSiteLogins } from "./marketing-logins";

process.env["EGGHEAD_RUNTIME"] = "local";
const url = z.string().parse(process.env["MARKETING_MYSQL_URL"]);
assert.equal(assertLocalDockerDatabaseUrl(url).database, "marketing_test");
const setup = await mysql.createConnection(url);
await setup.query("CREATE DATABASE marketing_import_test");
await setup.end();
const raw = new URL("/marketing_import_test", url).href;
const pool = mysql.createPool(raw);
await useSiteLogins(pool, raw);
const db = drizzle(pool);
const dir = await mkdtemp(join(await privateScratchRoot(), "marketing-"));
after(async () => {
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
const file = join(dir, "input");
const key = "synthetic-marketing";
const block = "synthetic-suppression";
const refusedAt = "2021-01-01T00:00:00.000Z";
const member = {
  eventId: "private-click",
  source: "rails-opt-out",
  refusedAt,
  railsUserId: 1,
  email: "first@example.invalid",
  contactId: "Private-GUID",
  cioId: "Private-Profile",
};
const basic = { source: "kit", refusedAt, eventId: "another", email: "other@example.invalid" };
const input = (events: unknown[]) =>
  writeFile(file, events.map((x) => JSON.stringify(x) + "\n").join(""), { mode: 0o600 });
const rows = () => db.select().from(marketingOptOut);
const marker = () => db.insert(marketingOptOut).values(markerRow(key));
const run = async (...argv: string[]) => {
  const lines: string[] = [];
  const exit = await runMarketing(argv, (s) => lines.push(s));
  const output = lines.join("\n");
  assert.doesNotMatch(output, /private|@|synthetic|SELECT|INSERT|driver|mysql|another|first-user/i);
  const result = z.object({ plan: z.string().optional() }).passthrough().parse(JSON.parse(output));
  return { exit, output, result };
};
const load = (...args: string[]) => run("import", "--file", file, ...args);
const plan = async () => {
  const { exit, result, output } = await load();
  assert.equal(exit, 0, output);
  return z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(result.plan);
};
const apply = (hash: string) => load("--apply", "--plan", hash);
const compare = (path = join(dir, randomUUID())) =>
  run("compare", "--file", file, "--differences", path);
const link = (id: string, ...args: string[]) =>
  run("link", "--user", id, "--profile", "Private-Profile", "--refused-at", refusedAt, ...args);
const ddl = async (name: string) =>
  pool.query(await readFile(new URL("../apps/web/src/" + name, import.meta.url), "utf8"));
await ddl("marketing/migrations/0001-marketing-opt-out.sql");
await ddl("signup/migrations/0004-member-email-change.sql");
await pool.query(
  "CREATE TABLE egghead_LegacyIdentityIndexLock (id INT PRIMARY KEY,suppressionKeyFingerprint CHAR(64))",
);
await pool.execute("INSERT INTO egghead_LegacyIdentityIndexLock VALUES (1,?)", [
  await suppressionKeyFingerprint(block),
]);
await pool.query(
  "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY,email VARCHAR(255) UNIQUE,legacyRailsUserId VARCHAR(255) UNIQUE,createdAt TIMESTAMP(3) DEFAULT '2020-01-01 00:00:00')",
);
await pool.query(
  "CREATE TABLE egghead_ErasureSuppression (hmac CHAR(64) PRIMARY KEY,liftedAt DATETIME)",
);
await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NOW())", [
  await suppressionHmac("blocked@example.invalid", block),
]);
beforeEach(async () => {
  Object.assign(process.env, {
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: block,
    MARKETING_WRITER_DATABASE_URL: raw,
    MARKETING_READER_DATABASE_URL: raw,
  });
  delete process.env["EGGHEAD_MARKETING_LIST_VERIFIED"];
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query("DELETE FROM egghead_ErasureSuppression WHERE liftedAt IS NULL");
  await pool.query("DELETE FROM egghead_MemberEmailChange");
  await pool.query("DELETE FROM egghead_User");
  await pool.query(
    "INSERT INTO egghead_User (id,email,legacyRailsUserId) VALUES ('first-user','first@example.invalid','1'),('second-user','second@example.invalid','2')",
  );
  await input([member, basic]);
});
void test("contact lookup writes only the open page contact to a new private file", async () => {
  await marker();
  const id = randomUUID();
  const identifier = "co_123456789abcd";
  await db.insert(marketingOptOut).values({
    id,
    eventKey: "visit",
    kind: "contact",
    identifier,
    source: "mail-page",
    refusedAt: new Date(),
  });
  const path = join(dir, randomUUID());
  const output: string[] = [];
  const lookup = (destination: string) =>
    runMarketing(["contact", "--row", id, "--output", destination], (s) => output.push(s));
  delete process.env["MARKETING_WRITER_DATABASE_URL"];
  assert.equal(await lookup(path), 0);
  assert.equal(await readFile(path, "utf8"), identifier + "\n");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await lookup(path), 2);
  await pool.execute("UPDATE egghead_MarketingOptOut SET endedAt=NOW() WHERE id=?", [id]);
  assert.equal(await lookup(path + "-ended"), 2);
  assert.deepEqual(output, []);
});

void test("dry run and disabled commands do not write, first real line and marker commit together", async () => {
  const hash = await plan();
  assert.deepEqual(await rows(), []);
  delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
  assert.equal((await apply(hash)).exit, 2);
  assert.equal((await link("first-user", "--apply")).exit, 2);
  assert.equal((await compare()).exit, 2);
  assert.deepEqual(await rows(), []);
  process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
  await pool.query(
    "CREATE TRIGGER interrupt BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW BEGIN IF NEW.kind <> 'key' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private'; END IF; END",
  );
  try {
    assert.equal((await apply(hash)).exit, 2);
    assert.deepEqual(await rows(), []);
  } finally {
    await pool.query("DROP TRIGGER interrupt");
  }
  assert.equal((await apply(hash)).exit, 0);
  const stored = await rows();
  assert.equal(stored.length, 6);
  assert.equal(stored.find((r) => r.kind === "key")?.identifier, markerRow(key).identifier);
  assert.deepEqual(
    stored
      .filter((r) => r.kind === "contact" || r.kind === "cio" || r.kind === "user")
      .map((r) => r.identifier)
      .toSorted(),
    ["Private-Profile", "first-user", "private-guid"],
  );
  assert.doesNotMatch(JSON.stringify(stored), /@/);
  assert.equal((await apply(await plan())).exit, 0);
  assert.deepEqual(await rows(), stored);
});
void test("invalid input stops at its line and private plans bind the file, key, age, target and marker", async (t) => {
  await input([member, { ...basic, source: "private" }]);
  const invalid = await load();
  assert.equal(invalid.exit, 2);
  assert.equal(invalid.result["line"], 2);
  await input([member, { ...basic, timeUnknown: true, laterYesAt: "2023-01-01T00:00:00Z" }]);
  assert.equal((await load()).result["line"], 2);
  assert.equal((await compare()).result["line"], 2);
  await input([member]);
  const hash = await plan();
  assert.equal((await load("--apply")).exit, 2);
  const path = file + "." + hash + ".plan";
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const data = await readFile(path, "utf8");
  assert.doesNotMatch(data, /private|@|first-user|synthetic/i);
  await writeFile(path, data + " ");
  assert.equal((await apply(hash)).exit, 2);
  await writeFile(path, data);
  await input([basic]);
  assert.equal((await apply(hash)).exit, 2);
  await input([member]);
  await sequence(["wrong", key + "\n", " " + key, block], async (k) => {
    process.env["EGGHEAD_MARKETING_HMAC_KEY"] = k;
    assert.equal((await apply(hash)).exit, 2);
  });
  process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
  const time = Date.now();
  const clock = t.mock.method(Date, "now", () => time + 86400001);
  assert.equal((await apply(hash)).exit, 2);
  clock.mock.restore();
  process.env["MARKETING_WRITER_DATABASE_URL"] = url;
  assert.equal((await apply(hash)).exit, 2);
  process.env["MARKETING_WRITER_DATABASE_URL"] = raw;
  assert.deepEqual(await rows(), []);
  await marker();
  assert.equal((await apply(hash)).exit, 2);
  await pool.query("UPDATE egghead_MarketingOptOut SET identifier='bad'");
  assert.equal((await load()).exit, 2);
  assert.equal((await compare()).exit, 2);
  assert.equal((await link("first-user", "--apply")).exit, 2);
});

void test("Support can stop just a mailbox before signup, without a provider profile", async (t) => {
  await input([{ ...basic, source: "support", eventId: "cnv_private-" + refusedAt }]);
  const hash = await plan();
  assert.deepEqual(await rows(), []);
  assert.equal((await apply(hash)).exit, 0);
  const stored = (await rows()).filter((r) => r.kind !== "key");
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.kind, "address");
  assert.equal(stored[0]?.source, "support");
  assert.equal(stored[0]?.endedAt, null);
  assert.equal(deliverySources.includes("support"), false);
  assert.deepEqual((await load()).result["reasons"], { existing: 1 });
  const comparison = await compare();
  assert.equal(comparison.exit, 0);
  assert.deepEqual(
    z.object({ open: z.number(), support: z.number() }).parse(comparison.result["people"]),
    { open: 1, support: 0 },
  );

  // The send check needs an account. Create it after the import, without a copied stop.
  await pool.execute("INSERT INTO egghead_User (id,email) VALUES ('joined',?)", [basic.email]);
  process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] = "true";
  t.after(closeEggheadDatabase);
  const links = { contactGuids: [], cioIds: [] };
  assert.equal(
    await maySendMarketing({ ...links, userId: "first-user", email: member.email }),
    true,
  );
  assert.equal(await maySendMarketing({ ...links, userId: "joined", email: basic.email }), false);
});

void test("import and comparison use the same mailboxes as a site refusal", async () => {
  const emails = ["R&D@example.invalid ", "Élève@example.invalid"];
  await input(emails.map((email, i) => ({ ...basic, email, eventId: String(i) })));
  assert.equal((await apply(await plan())).exit, 0);
  const stored = (await rows()).filter((row) => row.kind === "address");
  assert.deepEqual(
    stored.map((row) => row.identifier).toSorted(),
    (await Promise.all(emails.map((email) => suppressionHmac(email, key)))).toSorted(),
  );
  assert.equal((await compare()).exit, 0);
  await input([{ ...basic, email: "one@example.invalid,two@example.invalid" }]);
  assert.equal((await load()).result["line"], 1);
});

void test("only the legacy id identifies an account, and a block omits just that address", async () => {
  await input([
    { ...member, email: "blocked@example.invalid", railsUserId: undefined },
    { ...basic, email: "first@example.invalid", railsUserId: "88", cioId: "standalone" },
    { ...basic, eventId: "choice", topicOnly: true },
    {
      ...basic,
      eventId: "conflict",
      railsUserId: "2",
      cioId: "mismatch",
      contactId: "wrong-person",
    },
  ]);
  const result = await apply(await plan());
  assert.equal(result.exit, 0);
  assert.match(result.output, /blocked/);
  assert.match(result.output, /missingMember/);
  assert.match(result.output, /mismatch/);
  const stored = await rows();
  assert.equal(
    stored.some((r) => r.kind === "user" || r.identifier === "wrong-person"),
    false,
  );
  assert.deepEqual(
    stored
      .filter((r) => r.kind === "cio")
      .map((r) => r.identifier)
      .toSorted(),
    ["Private-Profile", "mismatch", "standalone"],
  );
  assert.equal(stored.filter((r) => r.kind === "address").length, 2);
});

void test("a matching mailbox cannot clear a different member without a recorded move", async () => {
  await input([{ ...basic, railsUserId: "1" }]);
  const hash = await plan();
  assert.equal((await apply(hash)).exit, 0);
  assert.deepEqual(
    (await rows()).filter((row) => row.kind !== "key").map((row) => row.kind),
    ["address"],
  );
  const path = join(dir, randomUUID());
  const result = await compare(path);
  assert.equal(result.exit, 1);
  assert.equal(result.result["heldLines"], 1);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { line: 1, reason: "mismatch" });
  assert.match(await readFile(file + "." + hash + ".plan", "utf8"), /"line":1,"reason":"mismatch"/);
  await input([basic]);
  assert.equal((await compare()).exit, 0);
});

void test("a vanished member alone counts as gone until the legacy id returns", async () => {
  await input([{ ...basic, email: undefined, railsUserId: 999 }, member]);
  const hash = await plan();
  assert.match(
    await readFile(file + "." + hash + ".plan", "utf8"),
    /"line":1,"reason":"noIdentity"/,
  );
  const loaded = await apply(hash);
  assert.equal(loaded.exit, 0);
  assert.equal(loaded.result["written"], 1);
  assert.match(loaded.output, /"noIdentity":1/);
  const absent = await compare();
  assert.equal(absent.exit, 0);
  assert.match(absent.output, /"gone":1/);
  await pool.query("UPDATE egghead_User SET legacyRailsUserId='999' WHERE id='second-user'");
  assert.equal((await compare()).exit, 1);
});

void test("unusable profiles and addresses need review without stopping the next refusal", async () => {
  await input([
    { ...basic, email: undefined, railsUserId: 999, cioId: "private@example.invalid" },
    { ...basic, eventId: "address", email: "private", railsUserId: 999 },
    { ...basic, eventId: "contact", email: undefined, contactId: "private value" },
    member,
  ]);
  const hash = await plan();
  const review = await readFile(file + "." + hash + ".plan", "utf8");
  assert.doesNotMatch(review, /private|@/);
  assert.equal(review.match(/"reason":"noIdentity"/g)?.length, 3);
  const loaded = await apply(hash);
  assert.equal(loaded.exit, 0);
  assert.equal(loaded.result["written"], 1);
  assert.match(loaded.output, /"noIdentity":3/);
  const compared = await compare();
  assert.equal(compared.exit, 1);
  assert.equal(compared.result["unexplained"], 3);
});

void test("an unusable address is counted and the member or profile still counts", async () => {
  await input([
    { ...member, email: "private" },
    { ...basic, email: "private", cioId: "profile" },
  ]);
  const loaded = await apply(await plan());
  assert.equal(loaded.exit, 0);
  assert.equal(loaded.result["omittedAddresses"], 2);
  assert.equal(
    (await rows()).some((row) => row.kind === "address"),
    false,
  );
  assert.equal((await compare()).exit, 0);
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='user'");
  assert.equal((await compare()).exit, 1);
});

void test("a member's refusal cannot be explained by a previous mailbox owner's click", async () => {
  await input([{ ...basic, email: member.email }]);
  assert.equal((await apply(await plan())).exit, 0);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt='2022-01-01',endReason='click',endingKey='recorded' WHERE kind='address'",
  );
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'second-user',?,?,'released','2023-01-01')",
    [
      await suppressionHmac(member.email, block),
      await suppressionHmac("second@example.invalid", block),
    ],
  );
  await pool.query("UPDATE egghead_User SET createdAt='2024-01-01' WHERE id='first-user'");
  await input([member]);
  const compared = await compare();
  assert.equal(compared.exit, 1);
  assert.equal(compared.result["unexplained"], 1);
});

void test("only the same stored member makes a corrected line complete", async () => {
  await input([{ ...member, email: undefined }]);
  assert.equal((await apply(await plan())).exit, 0);
  await input([{ ...member, email: undefined, railsUserId: 2 }]);
  const loaded = await apply(await plan());
  assert.equal(loaded.exit, 3);
  assert.equal(loaded.result["incomplete"], 1);
});

async function moveFirst() {
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'first-user',?,?,'done','2022-01-01')",
    [await suppressionHmac(basic.email, block), await suppressionHmac(member.email, block)],
  );
}

for (const state of ["existing", "ended"]) {
  void test("reloading a member's refusal after a move keeps it " + state, async () => {
    const setEmail = (email: string) =>
      pool.execute("UPDATE egghead_User SET email=? WHERE id='first-user'", [email]);
    await setEmail(basic.email);
    await input([{ ...basic, railsUserId: 1 }]);
    assert.equal((await apply(await plan())).exit, 0);
    if (state === "ended")
      await pool.query(
        "UPDATE egghead_MarketingOptOut SET endedAt='2021-06-01',endReason='click',endingKey='recorded' WHERE kind IN ('user','address')",
      );
    await setEmail(member.email);
    await moveFirst();
    const before = await rows();
    const hash = await plan();
    const loaded = await apply(hash);
    assert.equal(loaded.exit, 0, loaded.output);
    assert.deepEqual(loaded.result["reasons"], { [state]: 1 });
    assert.doesNotMatch(await readFile(file + "." + hash + ".plan", "utf8"), /"incomplete"/);
    assert.deepEqual(await rows(), before);
    assert.equal((await compare()).exit, 0);
  });
}

void test("an address-only event still needs a new event ID for a different mailbox", async () => {
  await input([basic]);
  assert.equal((await apply(await plan())).exit, 0);
  const before = await rows();
  await input([{ ...basic, email: member.email }]);
  const loaded = await apply(await plan());
  assert.equal(loaded.exit, 3);
  assert.equal(loaded.result["incomplete"], 1);
  assert.deepEqual(await rows(), before);
});

void test("a corrected reserved address needs a fresh event to add its proven owner", async () => {
  await moveFirst();
  await input([basic]);
  assert.equal((await apply(await plan())).exit, 0);
  const before = await rows();
  const corrected = { ...basic, railsUserId: 1, cioId: "profile" };
  await input([corrected]);
  const hash = await plan();
  const loaded = await apply(hash);
  assert.equal(loaded.exit, 3);
  assert.match(loaded.output, /"incomplete":1/);
  assert.match(
    await readFile(file + "." + hash + ".plan", "utf8"),
    /"line":1,"reason":"incomplete"/,
  );
  assert.deepEqual(await rows(), before);
  assert.equal((await compare()).exit, 1);
  await input([{ ...corrected, eventId: "corrected" }]);
  assert.equal((await apply(await plan())).exit, 0);
  assert.equal((await compare()).exit, 0);
});

for (const partial of ["old", "released", "blocked", "contact", "other-click"]) {
  void test("a member needs their own id despite a partial match on " + partial, async () => {
    await moveFirst();
    if (partial === "released") {
      await pool.query("UPDATE egghead_MemberEmailChange SET state='released'");
      await input([{ ...basic, refusedAt: "2023-01-01T00:00:00.000Z" }]);
    } else if (partial === "contact") {
      await input([{ ...basic, email: undefined, contactId: member.contactId }]);
    } else await input([basic]);
    assert.equal((await apply(await plan())).exit, 0);
    if (partial === "blocked") {
      await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", [
        await suppressionHmac(basic.email, block),
      ]);
      await pool.query(
        "UPDATE egghead_MarketingOptOut SET endedAt=NOW(), endReason='release' WHERE kind='address'",
      );
    }
    if (partial === "other-click")
      await pool.query(
        "UPDATE egghead_MarketingOptOut SET endedAt='2023-01-01',endReason='click',endingKey='recorded' WHERE kind='address'",
      );
    await input([{ ...member, email: partial === "contact" ? undefined : basic.email }]);
    const path = join(dir, randomUUID());
    assert.equal((await compare(path)).exit, 1);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { line: 1, reason: "partial" });
  });
}

for (const state of ["open", "blocked"]) {
  void test("a member's current address alone is a partial match when " + state, async () => {
    if (state === "blocked")
      await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", [
        await suppressionHmac(member.email, block),
      ]);
    await input([state === "open" ? { ...basic, email: member.email } : basic]);
    assert.equal((await apply(await plan())).exit, 0);
    await input([{ ...member, email: undefined }]);
    const path = join(dir, randomUUID());
    assert.equal((await compare(path)).exit, 1);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { line: 1, reason: "partial" });
    assert.equal((await apply(await plan())).exit, 0);
    assert.equal((await compare()).exit, 0);
  });

  void test(
    "a line without a member needs every id even when the mailbox is " + state,
    async () => {
      const email = state === "open" ? basic.email : "blocked@example.invalid";
      await input([basic]);
      assert.equal((await apply(await plan())).exit, 0);
      const entry = { ...member, railsUserId: undefined, email };
      await input([entry]);
      const path = join(dir, randomUUID());
      assert.equal((await compare(path)).exit, 1);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { line: 1, reason: "partial" });
      assert.equal((await apply(await plan())).exit, 0);
      assert.equal((await compare()).exit, 0);
      await pool.query(
        "UPDATE egghead_MarketingOptOut SET endedAt='2022-01-01',endReason='click',endingKey='recorded' WHERE kind='contact'",
      );
      assert.equal((await compare()).exit, 0);
      await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='cio'");
      assert.equal((await compare()).exit, 1);
      await input([{ ...entry, email: undefined }]);
      assert.equal((await compare()).exit, 1);
    },
  );
}

void test("only the exact profile or contact explains a line with neither member nor address", async () => {
  const profile = { ...basic, email: undefined, cioId: "Case" };
  const contact = { ...basic, email: undefined, contactId: "guid", eventId: "contact" };
  await input([profile, contact]);
  assert.equal((await apply(await plan())).exit, 0);
  assert.equal((await compare()).exit, 0);
  await input([
    { ...profile, cioId: "case" },
    { ...contact, contactId: "different" },
  ]);
  assert.equal((await compare()).result["unexplained"], 2);
  await input([{ ...profile, email: basic.email }]);
  assert.equal((await compare()).exit, 1);
});

void test("a stopped third can be approved again and finishes with exactly the uninterrupted rows", async () => {
  const events = Array.from({ length: 3000 }, (_, i) => ({
    ...basic,
    eventId: "event-" + i,
    cioId: "profile-" + i,
    email: undefined,
  }));
  await input(events);
  const snapshot = async () =>
    (await rows())
      .map(({ eventKey, source, kind, identifier, refusedAt: time }) =>
        JSON.stringify({ eventKey, source, kind, identifier, time }),
      )
      .toSorted();
  assert.equal((await apply(await plan())).exit, 0);
  const expected = await snapshot();
  await pool.query("DELETE FROM egghead_MarketingOptOut");
  await pool.query(
    "CREATE TRIGGER interrupt BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW BEGIN IF NEW.identifier='profile-1000' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private'; END IF; END",
  );
  try {
    const stopped = await apply(await plan());
    assert.equal(stopped.exit, 2);
    assert.equal(stopped.result["done"], 1000);
    assert.equal(stopped.result["remaining"], 2000);
  } finally {
    await pool.query("DROP TRIGGER interrupt");
  }
  const resumed = await load();
  assert.equal(resumed.result["existing"], 1000);
  assert.equal(resumed.result["pending"], 2000);
  assert.equal((await apply(z.string().parse(resumed.result.plan))).exit, 0);
  assert.deepEqual(await snapshot(), expected);
});
void test("a later click explains an ended refusal, a release does not and neither is reopened", async () => {
  await input([basic]);
  assert.equal((await apply(await plan())).exit, 0);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt='2022-01-01',endReason='click',endingKey='recorded' WHERE kind='address'",
  );
  const before = await rows();
  assert.equal((await apply(await plan())).exit, 0);
  assert.deepEqual(await rows(), before);
  assert.equal((await compare()).exit, 0);
  await pool.query("UPDATE egghead_MarketingOptOut SET endReason='release' WHERE kind='address'");
  assert.equal((await compare()).exit, 1);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endReason='click',endedAt='2021-01-01' WHERE kind='address'",
  );
  assert.equal((await compare()).exit, 1);
});
void test("comparison explains each source by person, reports both directions privately and refuses empty lists", async () => {
  await marker();
  assert.equal((await compare()).exit, 2);
  const many = Array.from({ length: 101 }, (_, i) => ({
    ...basic,
    eventId: "many-" + i,
    email: "person-" + i + "@example.invalid",
  }));
  await input([...many, member]);
  assert.equal((await apply(await plan())).exit, 0);
  const before = await rows();
  await input([
    ...many,
    member,
    { ...member, source: "customerio", eventId: "cross-source" },
    { ...basic, eventId: "blocked", email: "blocked@example.invalid" },
    { ...basic, eventId: "topic", topicOnly: true },
  ]);
  const clean = await compare();
  assert.equal(clean.exit, 0, clean.output);
  assert.deepEqual(await rows(), before);
  await pool.execute("DELETE FROM egghead_MarketingOptOut WHERE identifier=?", [
    await suppressionHmac("person-72@example.invalid", key),
  ]);
  const path = join(dir, "missing");
  const missing = await compare(path);
  assert.equal(missing.exit, 1);
  assert.equal(missing.result["unexplained"], 1);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const difference = await readFile(path, "utf8");
  assert.match(difference, /"line":73/);
  assert.equal((await compare(path)).exit, 2);
  assert.equal(await readFile(path, "utf8"), difference);
  assert.equal((await apply(await plan())).exit, 0);
  await saveMarketingOptOut(db, {
    source: "site",
    eventId: "live",
    refusedAt: new Date(),
    cioIds: ["known"],
  });
  assert.equal((await compare()).exit, 0);
  await pool.query("UPDATE egghead_MarketingOptOut SET source='' WHERE identifier='known'");
  assert.equal((await compare()).exit, 1);
  await input([]);
  assert.equal((await compare()).exit, 2);
  assert.equal((await load()).exit, 2);
  await input([member]);
  await pool.query("DELETE FROM egghead_MarketingOptOut WHERE kind='key'");
  assert.equal((await load()).exit, 2);
  assert.equal((await compare()).exit, 2);
});
void test("comparison knows our own page and the link of a report, and still counts an unknown source", async () => {
  await input([member]);
  assert.equal((await apply(await plan())).exit, 0);
  await saveMarketingOptOut(db, {
    source: "mail-page",
    eventId: "page",
    refusedAt: new Date(),
    contactGuids: ["co_page"],
  });
  await saveMarketingOptOut(db, {
    source: "customerio-link",
    eventId: "report",
    refusedAt: new Date(),
    cioIds: ["linked"],
  });
  await saveMarketingOptOut(db, {
    source: "old-mail-contact",
    eventId: "old-link",
    refusedAt: new Date(),
    contactGuids: ["co_old"],
  });
  await saveMarketingOptOut(db, {
    source: "old-mail-address",
    eventId: "old-form",
    refusedAt: new Date(),
    email: "old-form@example.invalid",
  });
  await saveMarketingOptOut(db, {
    source: "old-mail-typed",
    eventId: "old-typed",
    refusedAt: new Date(),
    email: "typed@example.invalid",
  });
  const known = await compare();
  assert.equal(known.exit, 0, known.output);
  assert.equal(known.result["unexplained"], 0);
  await saveMarketingOptOut(db, {
    source: "mail-pages",
    eventId: "stranger",
    refusedAt: new Date(),
    contactGuids: ["co_stranger"],
  });
  const stranger = (await rows()).find((row) => row.source === "mail-pages");
  const path = join(dir, "stranger");
  const mixed = await compare(path);
  assert.equal(mixed.exit, 1, mixed.output);
  assert.equal(mixed.result["unexplained"], 1);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    row: stranger?.id,
    reason: "source",
  });
});
void test("explicit links require a live member and never assign the same profile to two owners", async () => {
  await marker();
  assert.equal((await link("unknown", "--apply")).exit, 2);
  assert.equal((await link("first-user")).exit, 0);
  assert.equal((await rows()).length, 1);
  assert.equal((await link("first-user", "--apply")).exit, 0);
  assert.equal((await link("first-user", "--apply")).exit, 0);
  const conflict = await link("second-user", "--apply");
  assert.equal(conflict.exit, 2);
  assert.match(conflict.output, /LINK_CONFLICT/);
  assert.equal((await rows()).filter((r) => r.source === "operator-link").length, 2);
  const contact = (id: string) =>
    run("link", "--user", id, "--contact", "Private-GUID", "--refused-at", refusedAt, "--apply");
  const both = await Promise.all([contact("first-user"), contact("second-user")]);
  assert.deepEqual(
    both.map((r) => r.exit).toSorted((a, b) => a - b),
    [0, 2],
  );
  assert.equal(
    (await rows()).filter((r) => r.kind === "contact" && r.identifier === "private-guid").length,
    1,
  );
});
void test("an ended link rejects a different owner, skips the same event and accepts a new refusal", async () => {
  await marker();
  assert.equal((await link("first-user", "--apply")).exit, 0);
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt='2022-01-01',endReason='click',endingKey='recorded' WHERE source='operator-link'",
  );
  assert.equal((await link("second-user", "--apply")).exit, 2);
  assert.equal((await link("first-user", "--apply")).result["written"], 0);
  const again = () =>
    run(
      "link",
      "--user",
      "first-user",
      "--profile",
      "Private-Profile",
      "--refused-at",
      "2023-01-01T00:00:00Z",
      "--apply",
    );
  assert.equal((await again()).result["written"], 1);
  assert.equal((await again()).result["written"], 0);
  assert.equal((await rows()).filter((r) => r.source === "operator-link" && !r.endedAt).length, 2);
});
async function waitForLock(count = 1) {
  const start = Date.now();
  const check = async (): Promise<void> => {
    const [waiting] = await pool.query(
      "SELECT 1 FROM information_schema.innodb_trx t JOIN information_schema.processlist p ON p.id=t.trx_mysql_thread_id WHERE p.db=DATABASE() AND t.trx_state='LOCK WAIT'",
    );
    if (Array.isArray(waiting) && waiting.length >= count) return;
    if (Date.now() - start > 5000) assert.fail("No competing transaction");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return check();
  };
  await check();
}
void test("a deadlocked operator link checks the member again in a new transaction", async () => {
  await marker();
  const other = await pool.getConnection();
  try {
    await pool.query("CREATE TABLE link_barrier (id INT PRIMARY KEY, n INT)");
    await pool.query("INSERT INTO link_barrier VALUES ?", [
      Array.from({ length: 32 }, (_, i) => [i, 0]),
    ]);
    await pool.query(
      "CREATE TRIGGER hold_link BEFORE INSERT ON egghead_MarketingOptOut FOR EACH ROW UPDATE link_barrier SET n=n+1 WHERE id=0",
    );
    await other.beginTransaction();
    // Make this the larger transaction so InnoDB retries the smaller link.
    await other.query("UPDATE link_barrier SET n=n+1");
    const saving = link("first-user", "--apply");
    await waitForLock();
    await other.query("DELETE FROM egghead_User WHERE id='first-user'");
    await other.commit();
    const result = await saving;
    assert.equal(result.result["code"], "MEMBER_MISSING");
    assert.equal((await rows()).length, 1);
  } finally {
    await other.rollback();
    other.release();
    await pool.query("DROP TRIGGER IF EXISTS hold_link");
  }
});
for (const what of ["load", "live", "move", "release"]) {
  void test("an approved line is checked under lock against a competing " + what, async () => {
    await marker();
    const old = await suppressionHmac(member.email, block);
    const moved = await suppressionHmac("moved@example.invalid", block);
    const move =
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'first-user',?,?,'done','2022-01-01')";
    const change = "UPDATE egghead_User SET email='moved@example.invalid' WHERE id='first-user'";
    if (what === "release") {
      await pool.query(change);
      await pool.execute(move, [old, moved]);
    }
    const hash = await plan();
    const a = await pool.getConnection();
    try {
      await a.beginTransaction();
      await a.query("SELECT id FROM egghead_User WHERE id='first-user' FOR UPDATE");
      const first = apply(hash);
      const second = what === "load" ? apply(hash) : undefined;
      const live =
        what === "live"
          ? saveMarketingOptOut(db, {
              source: "site",
              refusedAt: new Date(),
              eventId: "direct",
              userId: "first-user",
            })
          : undefined;
      await waitForLock(second || live ? 2 : 1);
      if (what === "move") {
        await a.query(change);
        await a.execute(move, [old, moved]);
      }
      if (what === "release")
        await a.query("UPDATE egghead_MemberEmailChange SET state='released'");
      await a.commit();
      const [loaded, rival] = await Promise.all([first, second, live]);
      const stored = await rows();
      if (what === "move" || what === "release") {
        assert.equal(loaded.exit, 3, loaded.output);
        assert.equal(loaded.result["changed"], 1);
        assert.equal(stored.filter((r) => r.source === member.source).length, 0);
        assert.equal((await apply(await plan())).exit, 0);
        const address = await suppressionHmac(member.email, key);
        assert.equal(
          (await rows()).some((r) => r.identifier === address),
          what === "move",
        );
      } else {
        assert.ok([0, 3].includes(loaded.exit), loaded.output);
        if (rival) assert.ok([0, 3].includes(rival.exit), rival.output);
        assert.equal(stored.filter((r) => r.source === member.source).length, 4);
        if (live) assert.equal(stored.filter((r) => r.source === "site").length, 1);
      }
      assert.equal(stored.filter((r) => r.source === "kit").length, 1);
    } finally {
      await a.rollback();
      a.release();
    }
  });
}

void test("a later subscription needs a strictly later timestamp and click, and cannot end saved rows", async () => {
  const timestamp = "2022-01-01T00:00:00Z";
  const later = { laterYesAt: timestamp, laterYesId: "click" };
  const one = { ...basic, email: "clicked@example.invalid", eventId: "clicked", ...later };
  const two = { ...basic, email: "dated@example.invalid", eventId: "dated", laterYesAt: timestamp };
  const three = {
    ...basic,
    email: "tie@example.invalid",
    eventId: "tie",
    ...later,
    laterYesAt: refusedAt,
  };
  await input([one, two, three, { ...member, topicOnly: true }]);
  const loaded = await apply(await plan());
  assert.equal(loaded.exit, 0);
  assert.equal((await rows()).filter((r) => r.kind === "address").length, 2);
  assert.equal((await compare()).exit, 0);
  await input([{ ...two, ...later }]);
  assert.equal((await apply(await plan())).exit, 0);
  assert.equal(
    (await rows()).some((r) => r.endedAt),
    false,
  );
});
void test("a block removes only the mailbox of a verified account. Another live event leaves the plan usable", async () => {
  await pool.execute("UPDATE egghead_User SET email=? WHERE id='first-user'", [
    "blocked@example.invalid",
  ]);
  await marker();
  await input([{ ...member, email: "blocked@example.invalid" }]);
  const hash = await plan();
  await saveMarketingOptOut(db, {
    source: "site",
    eventId: "other",
    userId: "second-user",
    refusedAt: new Date(),
  });
  const result = await apply(hash);
  assert.equal(result.exit, 0, result.output);
  assert.deepEqual(
    (await rows())
      .filter((r) => r.source === member.source)
      .map((r) => r.kind)
      .toSorted(),
    ["cio", "contact", "user"],
  );
  assert.equal((await compare()).exit, 0);
});

for (const edit of ["move", "block", "undone"]) {
  void test("a comparison checks relevant history between page reads for " + edit, async () => {
    assert.equal((await apply(await plan())).exit, 0);
    const a = await pool.getConnection();
    try {
      await a.query("LOCK TABLES egghead_User WRITE");
      const comparison = compare();
      const start = Date.now();
      const observed = async (): Promise<void> => {
        const [waiting] = await pool.query(
          "SELECT id FROM information_schema.processlist WHERE db=DATABASE() AND id<>CONNECTION_ID() AND info LIKE '%egghead_User%'",
        );
        if (Array.isArray(waiting) && waiting.length) return;
        if (Date.now() - start > 5000) assert.fail("Reader did not reach the member");
        await new Promise((resolve) => setTimeout(resolve, 25));
        return observed();
      };
      await observed();
      if (edit === "move") {
        await a.query(
          "UPDATE egghead_User SET email='moved@example.invalid' WHERE id='first-user'",
        );
        await pool.execute(
          "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (UUID(),'first-user',?,?,'done')",
          [
            await suppressionHmac(member.email, block),
            await suppressionHmac("moved@example.invalid", block),
          ],
        );
      } else if (edit === "undone") {
        await pool.execute(
          "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state) VALUES (UUID(),'first-user',?,?,'undone')",
          [await suppressionHmac(basic.email, block), await suppressionHmac(member.email, block)],
        );
      } else
        await pool.execute("INSERT INTO egghead_ErasureSuppression VALUES (?,NULL)", [
          await suppressionHmac(basic.email, block),
        ]);
      await a.query("UNLOCK TABLES");
      const result = await comparison;
      assert.equal(result.exit, edit === "undone" ? 0 : 2, result.output);
      if (edit !== "undone") assert.equal(result.result["code"], "CHANGED_WHILE_READING");
    } finally {
      await a.query("UNLOCK TABLES");
      a.release();
    }
  });
}
void test("the reader has no writer fallback and an unreadable block list never clears a comparison", async () => {
  assert.equal((await apply(await plan())).exit, 0);
  delete process.env["MARKETING_READER_DATABASE_URL"];
  assert.equal((await compare()).exit, 2);
  process.env["MARKETING_READER_DATABASE_URL"] = raw;
  delete process.env["MARKETING_WRITER_DATABASE_URL"];
  assert.equal((await compare()).exit, 0);
  assert.equal((await load()).exit, 2);
  await pool.query("RENAME TABLE egghead_ErasureSuppression TO hidden");
  try {
    assert.equal((await compare()).exit, 2);
  } finally {
    await pool.query("RENAME TABLE hidden TO egghead_ErasureSuppression");
  }
});
void test("a competing edit to the event skips only that line and an ended import stays ended", async () => {
  await marker();
  const hash = await plan();
  await saveMarketingOptOut(db, {
    ...member,
    userId: "first-user",
    refusedAt: new Date(member.refusedAt),
  });
  await pool.query(
    "UPDATE egghead_MarketingOptOut SET endedAt='2022-01-01',endReason='click',endingKey='click' WHERE source='rails-opt-out'",
  );
  const result = await apply(hash);
  assert.equal(result.exit, 3);
  assert.equal(result.result["changed"], 1);
  assert.equal(result.result["written"], 1);
  const before = await rows();
  assert.equal((await apply(await plan())).exit, 0);
  assert.deepEqual(await rows(), before);
});

void test("a matched line cannot hide a held line for the same person in the same source", async () => {
  await pool.execute(
    "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'first-user',?,?,'done','2022-01-01')",
    [await suppressionHmac(basic.email, block), await suppressionHmac(member.email, block)],
  );
  const later = { ...basic, eventId: "later", refusedAt: "2023-01-01T00:00:00.000Z" };
  await input([later]);
  assert.equal((await apply(await plan())).exit, 0);
  assert.equal((await compare()).exit, 0);
  await input([basic, later, { ...basic, eventId: "earlier" }]);
  const result = await compare();
  assert.equal(result.exit, 1);
  assert.deepEqual(result.result["people"], {
    unexplained: 1,
    gone: 0,
    open: 0,
    blocked: 0,
    laterYes: 0,
    support: 0,
    topicOnly: 0,
  });
  assert.equal(result.result["heldLines"], 2);
});

for (const state of ["done", "released", "later", "unknown", "tie", "after-plan"]) {
  void test(
    "an import without a member reviews only refusals from before a move: " + state,
    async () => {
      const moved = await suppressionHmac("moved@example.invalid", block);
      const old = await suppressionHmac(basic.email, block);
      const later = state === "later" || state === "unknown";
      await pool.execute(
        "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (UUID(),'first-user',?,?,?,?)",
        [
          old,
          moved,
          state === "done" || state === "after-plan" ? "done" : "released",
          later ? "2020-01-01" : state === "tie" ? "2021-01-01" : "2022-01-01",
        ],
      );
      await input([{ ...basic, timeUnknown: state === "unknown" }, member]);
      const dry = await load();
      const hash = z.string().parse(dry.result.plan);
      const privatePlan = await readFile(file + "." + hash + ".plan", "utf8");
      const review = state !== "later";
      if (review) assert.match(privatePlan, /"line":1/);
      if (state === "after-plan")
        await pool.query("UPDATE egghead_MemberEmailChange SET state='released'");
      const result = await apply(hash);
      assert.equal(result.exit, state === "after-plan" ? 3 : 0, result.output);
      if (review) {
        assert.match(dry.output, /released|reserved/);
        assert.match(result.output, /released|reserved/);
      }
      const stored = await rows();
      assert.equal(
        stored.filter((r) => r.source === basic.source).length,
        state === "done" || state === "later" ? 1 : 0,
      );
      assert.equal(stored.filter((r) => r.source === member.source).length, 4);
      const path = join(dir, randomUUID());
      const compared = await compare(path);
      assert.equal(compared.exit, review ? 1 : 0, compared.output);
      if (review) assert.match(await readFile(path, "utf8"), /"line":1/);
    },
  );
}
