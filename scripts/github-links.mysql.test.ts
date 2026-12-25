// GitHub links on real MySQL 8. Creates and drops its own loopback *_test schema
// from the live-schema fixture and the reviewed sign-up DDL.
// GITHUB_LINKS_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm github:links:mysql-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, afterEach, before as beforeAll, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { AUTH_QUERY_FINGERPRINTS } from "../apps/web/src/db/auth-query-fingerprints";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import {
  connectFromEnvironment,
  printGithubLinks,
  readGithubIsOn,
  runGithubLinks,
  type Connect,
} from "./github-links";
import {
  emailSha256,
  GithubLinksRefused,
  isFresh,
  MAX_AGE_MS,
  planSchema,
  type RefusalCode,
} from "./github-links-model";
import { privateScratchRoot } from "./private-scratch";

const raw = process.env["GITHUB_LINKS_MYSQL_URL"];
if (!raw) throw new Error("GITHUB_LINKS_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The GitHub links suite refuses nonlocal MySQL");
const schema = `github_links_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const KEY = "synthetic-suppression-key-not-a-real-secret";
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
delete process.env["EGGHEAD_DB_READ_ONLY"];

const admin = await mysql.createConnection({ uri: server.href, timezone: "Z" });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
const root = await mkdtemp(join(await privateScratchRoot(), "github-links-"));
after(async () => {
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

/** Everything the script prints, and every refusal it throws, is checked. The
 * ids are words, so that one in the output can't pass for a count. */
const PERSONAL = /@|Synthetic|member-|github-\d|rails-\d|case-|message-|Maker|Approver/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);
afterEach(() => printed.forEach(namesNobody));

const file = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
beforeAll(async () => {
  const index = await file("../apps/web/src/signup/migrations/0001-legacy-identity-index.sql");
  await mapInOrder(
    [
      ...fixtureStatements(await file("../apps/builder-egghead/test/fixtures/live-schema.sql")),
      ...fixtureStatements(index.replaceAll(/^\s*--.*$/gm, "")),
    ],
    (statement) => db.query(statement),
  );
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
    [await suppressionKeyFingerprint(KEY)],
  );
});

const must = <T>(value: T | undefined): T => {
  assert.ok(value !== undefined);
  return value;
};

// --- Two sites --------------------------------------------------------------

type RailsAccount = {
  id: string;
  github: string;
  email: string | null;
  pro?: boolean;
  recent?: boolean;
  banned?: boolean;
};
let rails: RailsAccount[] = [];
beforeEach(async () => {
  rails = [];
  githubOn = false;
  siteChecks = 0;
  printed.length = 0;
  asked.length = 0;
  await mapInOrder(["Account", "User", "Session", "ErasureSuppression", "Entitlement"], (table) =>
    db.query(`DELETE FROM egghead_${table}`),
  );
});

const mail = (n: number) => `member-${n}@example.invalid`;
const NOTED = { githubDisconnectedAt: "2026-12-24T00:00:00.000Z" };
/** Member n on the new site, whose Rails account is number n. */
async function member(
  n: number,
  options: { fields?: object; email?: string; role?: string; id?: string; rails?: null } = {},
) {
  const userId = options.id ?? `member-${n}`;
  await db.query(
    "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, 'Synthetic', ?, ?)",
    [
      userId,
      options.email ?? mail(n),
      options.role ?? "user",
      JSON.stringify({
        kept: "yes",
        ...(options.rails === null ? {} : { legacyRailsUserId: `rails-${n}` }),
        ...options.fields,
      }),
    ],
  );
  return userId;
}
/** Rails account n, with a GitHub account. */
const onRails = (n: number, github: number, options: Partial<RailsAccount> = {}) =>
  void rails.push({ id: `rails-${n}`, github: `github-${github}`, email: mail(n), ...options });
const link = (github: number, userId: string, token: string | null = null) =>
  db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId, access_token) VALUES (?, 'oauth', 'github', ?, ?)",
    [userId, `github-${github}`, token],
  );
const signIn = (userId: string) =>
  db.query(
    "INSERT INTO egghead_Session (sessionToken, userId, expires) VALUES (?, ?, UTC_TIMESTAMP())",
    [`session-${userId}`, userId],
  );
const suppress = async (email: string) =>
  db.query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
    await suppressionHmac(email, KEY),
  ]);
const entitle = (userId: string, type = "egghead_all_access_subscription", deleted = false) =>
  db.query(
    "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, deletedAt) VALUES (?, ?, ?, 'fixture', '1', ?)",
    [`grant-${userId}`, type, userId, deleted ? "2026-01-01 00:00:00" : null],
  );
const readRows = async (sql: string, values: unknown[] = []) =>
  z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, values))[0]);
/** Every GitHub link here, as GitHub number → member number or id. */
async function links() {
  const rows = await readRows(
    "SELECT providerAccountId, userId FROM egghead_Account WHERE provider = 'github'",
  );
  return Object.fromEntries(
    rows.map((row) => [
      String(row["providerAccountId"]).replace("github-", ""),
      String(row["userId"]).replace("member-", ""),
    ]),
  );
}

// --- Running the script ----------------------------------------------------

type Hook = (connection: Connection) => void | Promise<void>;
/** What the script asked for each time it connected. */
const asked: Parameters<Connect>[0][] = [];
const SITE = "https://web.example.invalid";
let githubOn = false;
let siteChecks = 0;
const connected =
  (hook: Hook = () => undefined, target = "f".repeat(64), url = schemaUrl): Connect =>
  async (options) => {
    asked.push(options);
    const connection = await mysql.createConnection({ uri: url.href, timezone: "Z" });
    await hook(connection);
    return {
      db: connection,
      target,
      hash: (email) => suppressionHmac(email, KEY),
      githubIsOn: async (site) => {
        assert.equal(site, SITE);
        siteChecks += 1;
        return githubOn;
      },
    };
  };
const dir = () => mkdtemp(join(root, "run-"));
async function privateFile(name: string, text: string) {
  const path = join(await dir(), name);
  await writeFile(path, text, { mode: 0o600 });
  return path;
}
const exported = (takenAt = new Date().toISOString()) =>
  [
    ...rails.map(({ id, github, email, pro = false, recent = false, banned = false }) => ({
      id,
      github,
      emailSha256: email === null ? null : emailSha256(email),
      pro,
      recent,
      banned,
    })),
    { rows: rails.length, takenAt },
  ]
    .map((row) => `${JSON.stringify(row)}\n`)
    .join("");

const where = ["--database", schema, "--branch", "local"];
const outcome = z.looseObject({ mode: z.string(), planSha256: z.string().optional() });
async function run(argv: string[], connect = connected()) {
  const result = outcome.parse(await runGithubLinks([...argv, ...where], connect));
  namesNobody(JSON.stringify(result));
  return result;
}
const readReceipt = async (path: string) =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
/** What it says was done, after its first line. */
const what = (lines: Record<string, unknown>[]) =>
  lines.slice(1).map((line) => [line["action"], line["outcome"]]);
type Drafted = { path: string; sha: string };
const applyArgs = async ({ path, sha }: Drafted, approver = "An Approver") => {
  const receipt = join(await dir(), "receipt.jsonl");
  const argv = ["--apply", "--plan", path, "--expect-plan", sha, "--approved-by", approver];
  argv.push("--approval-message", "message-1", "--receipt", receipt);
  return { argv, receipt };
};
async function draft(source: string[], reading = connected()) {
  const path = join(await dir(), "plan.json");
  const dry = await run([...source, "--made-by", "The Maker", "--plan", path], reading);
  assert.equal(dry.mode, "dry-run");
  const drafted = { path, sha: dry.planSha256 ?? "" };
  return {
    ...drafted,
    dry,
    file: planSchema.parse(JSON.parse(await readFile(path, "utf8"))),
    apply: async (connect = connected()) => {
      const { argv, receipt } = await applyArgs(drafted);
      const result = await run(argv, connect);
      return { result, receipt: await readReceipt(receipt) };
    },
  };
}
type Answer = { github: number; to: string };
const railsFile = async (text = exported()) => [
  "--rails",
  await privateFile("rails.jsonl", text),
  "--site",
  SITE,
];
/** A dry run over both sites as they are now. */
async function plan(...answers: Answer[]) {
  const decisions = answers.map(({ github, to }) => ({
    github: `github-${github}`,
    userId: to,
    supportReference: "case-7",
  }));
  const drafted = await draft([
    ...(await railsFile()),
    ...(answers.length
      ? ["--decisions", await privateFile("d.json", JSON.stringify({ version: 1, decisions }))]
      : []),
  ]);
  assert.ok(drafted.file.format === "egghead-github-links/v1");
  const { people, counts } = drafted.file;
  return {
    ...drafted,
    counts,
    people: people.map((entry) => `${entry.github.replace("github-", "")} ${entry.why}`),
    cases: people,
  };
}
const tally = (removed: number, added: number, already = 0, skipped = 0, moved = 0, busy = 0) => ({
  mode: "apply",
  removed,
  moved,
  added,
  already,
  skipped,
  busy,
});
const refuses = (work: Promise<unknown>, code: RefusalCode) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof GithubLinksRefused, String(error));
    assert.equal(error.code, code);
    // A refusal carries nothing but its code: no cause, no quoted error.
    namesNobody(`${error.message} ${JSON.stringify(error)}`);
    assert.equal(error.cause, undefined);
    return true;
  });

// --- The links --------------------------------------------------------------

void test("links end up the way Rails has them, and a second run finds nothing to do", async () => {
  await link(101, await member(1)); // The same on both.
  onRails(1, 101);
  await link(102, await member(2)); // Gone from Rails.
  await member(3); // Not copied yet.
  onRails(3, 103);
  await link(104, await member(4)); // A different one on Rails now.
  onRails(4, 140);
  onRails(5, 105); // Nobody here.
  await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES ('member-2', 'oauth', 'egghead', 'github-102')",
  );

  const first = await plan();
  assert.deepEqual(first.counts, {
    "keep.matches": 1,
    "remove.goneFromRails": 1,
    "remove.changedOnRails": 1,
    "add.missing": 2,
    "skip.notHere": 1,
  });
  assert.deepEqual(first.people, []);
  assert.deepEqual(await links(), { 101: "1", 102: "2", 104: "4" }, "a dry run writes nothing");

  assert.deepEqual((await first.apply()).result, tally(2, 2));
  assert.deepEqual(await links(), { 101: "1", 103: "3", 140: "4" });
  // A copied link is the row the import writes: no token, no scope, no expiry.
  const [copied] = await readRows(
    "SELECT * FROM egghead_Account WHERE providerAccountId = 'github-103'",
  );
  const { userId, type, provider, providerAccountId, ...rest } = copied ?? {};
  assert.deepEqual(
    [userId, type, provider, providerAccountId],
    ["member-3", "oauth", "github", "github-103"],
  );
  assert.deepEqual(new Set(Object.values(rest)), new Set([null]));
  // A removal leaves no note that they turned GitHub off.
  assert.deepEqual(await fields("member-2"), { kept: "yes", legacyRailsUserId: "rails-2" });
  assert.deepEqual(await fields("member-4"), { kept: "yes", legacyRailsUserId: "rails-4" });
  // Another provider's link with the same number is left alone.
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_Account WHERE provider = 'egghead'")).length,
    1,
  );

  assert.deepEqual((await first.apply()).result, tally(0, 0, 4), "the same plan again is safe");
  const second = await plan();
  assert.deepEqual([second.dry["remove"], second.dry["add"]], [0, 0]);
});

void test("a member is found by their Rails account number, never by an address", async () => {
  // Rails accounts 1 and 2 have the addresses of members who aren't theirs.
  await member(1, { rails: null });
  onRails(1, 101);
  await member(2, { fields: { legacyRailsUserId: "rails-9" } });
  onRails(2, 102);
  // Their own Rails account, so the tool does read member 2.
  onRails(9, 109, { email: mail(2) });
  const planned = await plan();
  assert.deepEqual(planned.counts, { "skip.notHere": 2, "add.missing": 1 });
  assert.deepEqual((await planned.apply()).result, tally(0, 1));
  assert.deepEqual(await links(), { 109: "2" });
});

void test("a GitHub account that Rails moved to another account goes with it", async () => {
  await link(100, await member(1));
  await member(2);
  onRails(2, 100);
  const planned = await plan();
  assert.deepEqual(planned.counts, { "remove.goneFromRails": 1, "add.missing": 1 });
  assert.deepEqual((await planned.apply()).result, tally(1, 1));
  assert.deepEqual(await links(), { 100: "2" });
});

void test("it is taken from the old member even if the new one turned GitHub off", async () => {
  await link(100, await member(1));
  await member(2, { fields: NOTED });
  onRails(1, 110);
  onRails(2, 100);
  const planned = await plan();
  assert.deepEqual(planned.counts, {
    "remove.changedOnRails": 1,
    "add.missing": 1,
    "skip.disconnected": 1,
  });
  assert.deepEqual((await planned.apply()).result, tally(1, 1));
  assert.deepEqual(await links(), { 110: "1" });
});

void test("a shared GitHub account isn't kept by a member whose Rails account lacks it", async () => {
  await link(100, await member(3));
  await member(1);
  await member(2);
  onRails(1, 100);
  onRails(2, 100);
  const planned = await plan();
  assert.deepEqual(planned.counts, { "remove.goneFromRails": 1, "person.sharedUnlinked": 1 });
  assert.deepEqual((await planned.apply()).result, tally(1, 0));
  assert.deepEqual(await links(), {});
});

void test("the same link on both sites stays, even with a different address or none", async () => {
  await link(101, await member(1));
  onRails(1, 101, { email: "moved@example.invalid" });
  await link(102, await member(2));
  onRails(2, 102, { email: null });
  const planned = await plan();
  assert.deepEqual(planned.counts, { "keep.matches": 2 });
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), { 101: "1", 102: "2" });
});

void test("a Rails account with no address goes to a person, and the rest go on", async () => {
  await member(1);
  onRails(1, 101, { email: null });
  await member(2);
  onRails(2, 102);
  const planned = await plan();
  assert.deepEqual(planned.people, ["101 emailDiffers"]);
  assert.deepEqual((await planned.apply()).result, tally(0, 1));
  assert.deepEqual(await links(), { 102: "2" });
});

void test("the receipt says who made and approved it, and what happened to each member", async () => {
  await link(102, await member(2));
  await member(3);
  onRails(3, 103);
  const planned = await plan();
  const { receipt } = await planned.apply();
  const [head, ...lines] = receipt;
  assert.deepEqual(
    [head?.["madeBy"], head?.["approvedBy"], head?.["approvalMessage"], head?.["planSha256"]],
    ["The Maker", "An Approver", "message-1", planned.sha],
  );
  const { at, ...removed } = lines[0] ?? {};
  assert.ok(z.iso.datetime().safeParse(at).success);
  assert.deepEqual(removed, {
    action: "remove",
    outcome: "done",
    userId: "member-2",
    github: "github-102",
    why: "goneFromRails",
    supportReference: null,
  });
  assert.deepEqual([lines[1]?.["action"], lines[1]?.["userId"]], ["add", "member-3"]);
  assert.doesNotMatch(JSON.stringify(receipt), /@|Synthetic/);
});

void test("who never gets a link: a Disconnect, an erasure, a ban, a different address", async () => {
  await member(1, { fields: NOTED });
  await member(2, { email: "erased@users.invalid" });
  await member(3);
  await suppress(mail(3));
  await member(4, { role: "banned" });
  await member(5, { fields: { isBanned: true } });
  await member(6);
  await member(7);
  for (const n of [1, 2, 3, 4, 5]) onRails(n, 100 + n);
  onRails(6, 106, { banned: true });
  onRails(7, 107, { email: "someone-else@example.invalid" });
  const planned = await plan();
  assert.deepEqual(planned.counts, {
    "skip.disconnected": 1,
    "skip.erased": 2,
    "skip.banned": 3,
    "person.emailDiffers": 1,
  });
  assert.deepEqual(planned.people, ["107 emailDiffers"]);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), {});
});

void test("an erasure that was lifted no longer counts, for a copy or for a note", async () => {
  await member(1);
  await member(2, { fields: NOTED });
  onRails(1, 101);
  await suppress(mail(1));
  await suppress(mail(2));
  await db.query("UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP(3)");
  assert.deepEqual((await (await plan()).apply()).result, tally(0, 1));
  assert.deepEqual((await (await clear("member-2")).apply()).result, {
    mode: "apply",
    clearNote: "done",
  });
});

void test("an address that differs only by case or outer spaces is the same address", async () => {
  await member(1);
  onRails(1, 101, { email: ` MEMBER-1@Example.invalid\n` });
  assert.equal((await plan()).counts["add.missing"], 1);
});

void test("a Disconnect beats Rails, even where a link is stored", async () => {
  await link(101, await member(1, { fields: NOTED }));
  onRails(1, 101);
  const planned = await plan();
  assert.deepEqual(planned.counts, { "remove.disconnected": 1, "skip.disconnected": 1 });
  assert.deepEqual((await planned.apply()).result, tally(1, 0));
  assert.deepEqual(await links(), {});
});

void test("a link nobody can explain, or with a token, is listed and never touched", async () => {
  await link(101, "member-gone");
  await link(102, await member(2, { email: "erased@users.invalid" }));
  await link(103, await member(3));
  await suppress(mail(3));
  await link(104, await member(4, { rails: null }));
  await link(105, await member(5), "synthetic-token"); // Rails agrees with it.
  onRails(5, 105);
  await link(106, await member(6), "synthetic-token"); // Rails has another.
  onRails(6, 160);
  await link(107, await member(7), "synthetic-token"); // Rails has none.
  const before = await links();
  const planned = await plan();
  assert.deepEqual(planned.people, [
    "101 unexplained",
    "102 unexplained",
    "103 suppressed",
    "104 unexplained",
    "105 hasToken",
    "106 hasToken",
    "107 hasToken",
    "160 anotherGithub",
  ]);
  assert.deepEqual(planned.cases[0]?.accounts, [
    {
      railsId: null,
      userId: "member-gone",
      linked: true,
      pro: null,
      recentOnRails: null,
      signedInHere: null,
      sameEmail: null,
    },
  ]);
  // Rails was read for this one. Use of the new site wasn't.
  assert.deepEqual(planned.cases[4]?.accounts, [
    {
      railsId: "rails-5",
      userId: "member-5",
      linked: true,
      pro: null,
      recentOnRails: false,
      signedInHere: null,
      sameEmail: true,
    },
  ]);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), before);
});

void test("a suppressed member's link has its own count, and stays as it is", async () => {
  await link(101, await member(1)); // The same on Rails.
  onRails(1, 101);
  await link(102, await member(2)); // Rails has none.
  await link(103, await member(3)); // Rails has another.
  onRails(3, 130);
  await link(104, await member(4, { fields: NOTED })); // They turned GitHub off too.
  await mapInOrder([1, 2, 3, 4], (n) => suppress(mail(n)));
  const before = await storedLinks();
  const planned = await plan();
  assert.deepEqual(planned.counts, { "person.suppressed": 4, "skip.erased": 1 });
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await storedLinks(), before);
  // Unless a person gives it to someone who has it on Rails.
  onRails(5, 102);
  const given = await plan({ github: 102, to: await member(5) });
  assert.equal(given.counts["move.decided"], 1);
});

void test("an erased member's leftover link isn't counted as a suppressed one", async () => {
  await link(101, await member(1, { email: "erased@users.invalid" }));
  await suppress("erased@users.invalid");
  onRails(9, 109);
  assert.deepEqual((await plan()).people, ["101 unexplained"]);
});

void test("a link with any stored token counts as one the import didn't write", async () => {
  await mapInOrder(
    ["refresh_token", "access_token", "oauth_token", "oauth_token_secret", "id_token"],
    async (column) => {
      await db.query("DELETE FROM egghead_Account");
      await db.query("DELETE FROM egghead_User");
      rails = [];
      await link(101, await member(1));
      onRails(2, 102);
      await db.query(`UPDATE egghead_Account SET ${column} = 'synthetic-token'`);
      assert.deepEqual((await plan()).people, ["101 hasToken"], column);
    },
  );
});

void test("a different GitHub on Rails and a different address: nothing changes until a person says", async () => {
  await link(101, await member(1));
  onRails(1, 110, { email: "moved@example.invalid", pro: true, recent: true });
  const planned = await plan();
  assert.deepEqual(planned.people, ["101 emailDiffers", "110 emailDiffers"]);
  // What Rails says about the linked member, whose GitHub account is another one there.
  const { pro, recentOnRails, sameEmail } = must(planned.cases[0]?.accounts[0]);
  assert.deepEqual([pro, recentOnRails, sameEmail], [true, true, false]);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), { 101: "1" });

  const answered = await plan({ github: 110, to: "member-1" });
  assert.deepEqual(answered.counts, { "remove.changedOnRails": 1, "add.decided": 1 });
  assert.deepEqual((await answered.apply()).result, tally(1, 1));
  assert.deepEqual(await links(), { 110: "1" });
});

// --- One GitHub account, several Rails accounts -----------------------------

/** GitHub 100 is on Rails accounts 1 and 2, and linked to member 1 here. */
async function shared(one: Partial<RailsAccount>, two: Partial<RailsAccount>) {
  await link(100, await member(1));
  await member(2);
  onRails(1, 100, one);
  onRails(2, 100, two);
}

void test("a shared GitHub account stays where it is, and the others get nothing", async () => {
  await shared({}, {});
  const planned = await plan();
  assert.deepEqual(planned.counts, { "keep.matchesShared": 1, "skip.linkedToAnother": 1 });
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), { 100: "1" });
});

void test("Pro on another account goes to a person, unless the linked one has it too", async () => {
  await shared({ recent: true }, { pro: true, email: "moved@example.invalid" });
  await signIn("member-1");
  const planned = await plan();
  assert.deepEqual(planned.people, ["100 sharedProElsewhere"]);
  assert.deepEqual(
    planned.cases[0]?.accounts.map(({ railsId: _, ...account }) => account),
    [
      {
        userId: "member-1",
        linked: true,
        pro: false,
        recentOnRails: true,
        signedInHere: true,
        sameEmail: true,
      },
      {
        userId: "member-2",
        linked: false,
        pro: true,
        recentOnRails: false,
        signedInHere: false,
        sameEmail: false,
      },
    ],
  );
  await entitle("member-1");
  assert.deepEqual((await plan()).counts, {
    "keep.matchesShared": 1,
    "skip.linkedToAnother": 1,
  });
});

void test("access bought here counts as Pro; ended access and a legacy label don't", async () => {
  await shared({}, {});
  await entitle("member-2");
  assert.deepEqual((await plan()).people, ["100 sharedProElsewhere"]);
  await db.query("DELETE FROM egghead_Entitlement");
  await entitle("member-2", undefined, true);
  assert.deepEqual((await plan()).people, []);
  await db.query("DELETE FROM egghead_Entitlement");
  await entitle("member-2", "egghead_legacy_pro_quarantine");
  assert.deepEqual((await plan()).people, []);
});

void test("an unused link beside an active account goes to a person; a used one or Pro stays", async () => {
  await shared({}, { recent: true });
  assert.deepEqual((await plan()).people, ["100 sharedLinkedUnused"]);
  await signIn("member-1");
  assert.deepEqual((await plan()).people, []);
  await db.query("DELETE FROM egghead_Session");
  await entitle("member-1");
  assert.deepEqual((await plan()).people, []);
});

void test("a linked account used lately on the old site stays, though it never signed in here", async () => {
  await shared({ recent: true }, { recent: true });
  const planned = await plan();
  assert.deepEqual(planned.people, []);
  assert.deepEqual(planned.counts, { "keep.matchesShared": 1, "skip.linkedToAnother": 1 });
});

void test("another account counts as used if it was only used here", async () => {
  await shared({}, {});
  await signIn("member-2");
  assert.deepEqual((await plan()).people, ["100 sharedLinkedUnused"]);
  await signIn("member-1");
  assert.deepEqual((await plan()).people, []);
});

void test("a third account that has Pro is enough to ask a person", async () => {
  await shared({ recent: true }, { recent: true });
  await member(3);
  onRails(3, 100, { pro: true });
  const planned = await plan();
  assert.deepEqual(planned.people, ["100 sharedProElsewhere"]);
  assert.equal(planned.cases[0]?.accounts.length, 3);
});

void test("a shared GitHub account linked to nobody goes to a person, if anyone could have it", async () => {
  await member(1);
  onRails(1, 100);
  onRails(2, 100);
  onRails(3, 103);
  onRails(4, 103);
  await member(3, { fields: NOTED });
  const planned = await plan();
  assert.deepEqual(planned.people, ["100 sharedUnlinked"]);
  assert.equal(planned.counts["skip.shared"], 1);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
});

void test("a person's answer moves the link, keeps it, and settles the question", async () => {
  await shared({}, { pro: true });
  const kept = await plan({ github: 100, to: "member-1" });
  assert.deepEqual([kept.people, kept.counts["keep.decided"]], [[], 1]);

  const moved = await plan({ github: 100, to: "member-2" });
  assert.deepEqual(moved.people, []);
  assert.deepEqual(moved.counts, { "move.decided": 1 });
  assert.deepEqual([moved.dry["remove"], moved.dry["move"], moved.dry["add"]], [0, 1, 0]);
  const { result, receipt } = await moved.apply();
  assert.deepEqual(result, tally(0, 0, 0, 0, 1));
  assert.deepEqual(await links(), { 100: "2" });
  const { at, ...line } = receipt[1] ?? {};
  assert.ok(at);
  assert.deepEqual(line, {
    action: "move",
    outcome: "done",
    from: "member-1",
    userId: "member-2",
    github: "github-100",
    why: "decided",
    supportReference: "case-7",
  });
  assert.equal(receipt.length, 2);
  assert.deepEqual((await moved.apply()).result, tally(0, 0, 1), "the same plan again is safe");
  assert.deepEqual((await plan({ github: 100, to: "member-2" })).counts, {
    "keep.decided": 1,
    "skip.linkedToAnother": 1,
  });
});

void test("a move that can't be finished isn't begun: the other member would keep two", async () => {
  await shared({}, { pro: true });
  await link(200, "member-2");
  await member(3);
  // The second answer is refused, so member 2 keeps GitHub 200.
  const planned = await plan({ github: 100, to: "member-2" }, { github: 200, to: "member-3" });
  assert.deepEqual(planned.people, ["100 anotherGithub", "200 decisionRefused"]);
  assert.deepEqual([planned.dry["remove"], planned.dry["move"], planned.dry["add"]], [0, 0, 0]);
  await planned.apply();
  assert.deepEqual(await links(), { 100: "1", 200: "2" });
});

void test("a move goes through once the other member's old link is out of the way", async () => {
  await shared({}, { pro: true });
  await link(200, "member-2");
  const planned = await plan({ github: 100, to: "member-2" });
  assert.deepEqual(planned.counts, { "remove.changedOnRails": 1, "move.decided": 1 });
  assert.deepEqual((await planned.apply()).result, tally(1, 0, 0, 0, 1));
  assert.deepEqual(await links(), { 100: "2" });
});

void test("an answer that can't be carried out doesn't cost the member their old link", async () => {
  await link(100, await member(1), "synthetic-token");
  await link(200, await member(2));
  onRails(2, 100, { email: "moved@example.invalid" });
  const planned = await plan({ github: 100, to: "member-2" });
  assert.deepEqual(planned.people, ["100 hasToken", "200 emailDiffers"]);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), { 100: "1", 200: "2" });
});

void test("a Disconnect wins over an answer, even one that is refused", async () => {
  await link(100, await member(1, { fields: NOTED }));
  await member(2);
  onRails(1, 100);
  onRails(2, 100, { banned: true });
  const refused = await plan({ github: 100, to: "member-2" });
  assert.deepEqual(refused.counts, { "remove.disconnected": 1, "person.decisionRefused": 1 });
  assert.deepEqual((await refused.apply()).result, tally(1, 0));
  assert.deepEqual(await links(), {});

  await link(100, "member-1");
  rails = [{ ...must(rails[1]), banned: false }];
  const allowed = await plan({ github: 100, to: "member-2" });
  assert.deepEqual(allowed.counts, { "remove.disconnected": 1, "add.decided": 1 });
  assert.deepEqual((await allowed.apply()).result, tally(1, 1));
  assert.deepEqual(await links(), { 100: "2" });
});

void test("a person's answer is refused for a member who can't have it, and nothing moves", async () => {
  const cases: [string, () => Promise<unknown>, number?][] = [
    [
      "not on their Rails account",
      async () => void (rails[1] = { ...must(rails[1]), github: "github-9" }),
    ],
    [
      "disconnected",
      () =>
        db.query(
          "UPDATE egghead_User SET fields = JSON_SET(fields, '$.githubDisconnectedAt', NULL) WHERE id = 'member-2'",
        ),
    ],
    ["suppressed", () => suppress(mail(2))],
    [
      "erased",
      () =>
        db.query("UPDATE egghead_User SET email = 'erased@users.invalid' WHERE id = 'member-2'"),
    ],
    [
      "banned here",
      () => db.query("UPDATE egghead_User SET role = 'banned' WHERE id = 'member-2'"),
    ],
    ["banned on Rails", async () => void (rails[1] = { ...must(rails[1]), banned: true })],
    ["not here", () => db.query("DELETE FROM egghead_User WHERE id = 'member-2'")],
    ["would have two", () => link(200, "member-2", "synthetic-token")],
  ];
  await mapInOrder(cases, async ([name, spoil]) => {
    rails = [];
    await mapInOrder(["Account", "User", "ErasureSuppression"], (table) =>
      db.query(`DELETE FROM egghead_${table}`),
    );
    await shared({}, { pro: true });
    await spoil();
    const planned = await plan({ github: 100, to: "member-2" });
    assert.ok(planned.people.includes("100 decisionRefused"), name);
    await planned.apply();
    assert.equal((await links())["100"], "1", name);
  });
});
void test("an answer about a link with a token keeps it, but never moves it", async () => {
  await link(100, await member(1), "synthetic-token");
  await member(2);
  onRails(1, 100);
  onRails(2, 100);
  assert.deepEqual((await plan({ github: 100, to: "member-1" })).people, []);
  assert.deepEqual((await plan({ github: 100, to: "member-2" })).people, ["100 hasToken"]);
});

void test("an answer about a GitHub account neither site has is reported, not dropped", async () => {
  await member(1);
  onRails(1, 101);
  assert.deepEqual((await plan({ github: 999, to: "member-1" })).people, ["999 decisionRefused"]);
});

// --- Between the dry run and the apply --------------------------------------

void test("a copy is checked again: whatever changed since the dry run stops it", async () => {
  const set = (sql: string) => () =>
    db.query(`UPDATE egghead_User SET ${sql} WHERE id = 'member-1'`);
  const changes: [string, () => Promise<unknown>][] = [
    ["disconnected", set("fields = JSON_SET(fields, '$.githubDisconnectedAt', 'now')")],
    ["suppressed", () => suppress(mail(1))],
    ["erased", set("email = 'erased@users.invalid'")],
    ["another address", set("email = 'new@example.invalid'")],
    ["banned", set("role = 'banned'")],
    ["banned by field", set("fields = JSON_SET(fields, '$.isBanned', true)")],
    ["another Rails account", set("fields = JSON_SET(fields, '$.legacyRailsUserId', 'rails-9')")],
    ["gone", () => db.query("DELETE FROM egghead_User WHERE id = 'member-1'")],
    ["linked to another GitHub", () => link(109, "member-1")],
    ["the GitHub is taken", () => link(101, "member-other")],
  ];
  const again = async () => {
    rails = [];
    await mapInOrder(["Account", "User", "ErasureSuppression"], (table) =>
      db.query(`DELETE FROM egghead_${table}`),
    );
    await member(1);
    onRails(1, 101);
  };
  await mapInOrder(changes, async ([name, change]) => {
    await again();
    const planned = await plan();
    await change();
    const before = await links();
    assert.deepEqual((await planned.apply()).result, tally(0, 0, 0, 1), name);
    assert.deepEqual(await links(), before, name);

    // The same for a move: member 7 keeps the link that member 1 can't have now.
    if (name === "the GitHub is taken") return;
    await again();
    await link(101, await member(7));
    onRails(7, 101);
    const moving = await plan({ github: 101, to: "member-1" });
    assert.equal(moving.dry["move"], 1, name);
    await change();
    const held = await links();
    assert.equal(held["101"], "7");
    assert.deepEqual((await moving.apply()).result, tally(0, 0, 0, 1), `move: ${name}`);
    assert.deepEqual(await links(), held, `move: ${name}`);
  });
});

void test("a move is off if its link got a token, or its old member lost it", async () => {
  await shared({}, { pro: true });
  const planned = await plan({ github: 100, to: "member-2" });
  await db.query("UPDATE egghead_Account SET id_token = 'x'");
  assert.deepEqual((await planned.apply()).result, tally(0, 0, 0, 1));
  assert.deepEqual(await links(), { 100: "1" });
  await db.query("DELETE FROM egghead_Account");
  assert.deepEqual((await planned.apply()).result, tally(0, 0, 0, 1));
  assert.deepEqual(await links(), {});
});

void test("a move that meets a locked row is undone, and the run goes on", async () => {
  await shared({}, { pro: true });
  await member(3);
  onRails(3, 103);
  const planned = await plan({ github: 100, to: "member-2" });
  // MySQL gives up on the statement here and keeps the transaction open.
  const timeout = Object.assign(new Error("Lock wait timeout exceeded"), { errno: 1205 });
  const { result, receipt } = await planned.apply(connected(failsOn(INSERT, 1, timeout)));
  assert.deepEqual(result, tally(0, 1, 0, 0, 0, 1));
  assert.deepEqual(what(receipt), [
    ["move", "busy"],
    ["add", "done"],
  ]);
  assert.deepEqual(await links(), { 100: "1", 103: "3" });
  assert.deepEqual((await planned.apply()).result, tally(0, 0, 1, 0, 1));
});

void test("a move that fails halfway leaves the link where it was", async () => {
  await shared({}, { pro: true });
  const planned = await plan({ github: 100, to: "member-2" });
  const lost = new Error("synthetic outage");
  await assert.rejects(planned.apply(connected(failsOn(INSERT, 1, lost))));
  assert.deepEqual(await links(), { 100: "1" });
  assert.deepEqual((await planned.apply()).result, tally(0, 0, 0, 0, 1));
  assert.deepEqual(await links(), { 100: "2" });
});

void test("a removal is checked again too", async () => {
  const cases: [string, boolean, () => Promise<unknown>, ReturnType<typeof tally>][] = [
    [
      "has a token now",
      false,
      () => db.query("UPDATE egghead_Account SET id_token = 'x'"),
      tally(0, 0, 0, 1),
    ],
    [
      "moved",
      false,
      () => db.query("UPDATE egghead_Account SET userId = 'member-other'"),
      tally(0, 0, 1),
    ],
    [
      "note cleared",
      true,
      () =>
        db.query("UPDATE egghead_User SET fields = JSON_REMOVE(fields, '$.githubDisconnectedAt')"),
      tally(0, 0, 0, 1),
    ],
    ["member gone", false, () => db.query("DELETE FROM egghead_User"), tally(0, 0, 0, 1)],
    [
      "another Rails account",
      false,
      () =>
        db.query(
          "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', 'rails-9')",
        ),
      tally(0, 0, 0, 1),
    ],
    [
      "another address",
      false,
      () => db.query("UPDATE egghead_User SET email = 'new@example.invalid'"),
      tally(0, 0, 0, 1),
    ],
    [
      "another address, but still disconnected",
      true,
      () => db.query("UPDATE egghead_User SET email = 'new@example.invalid'"),
      tally(1, 0),
    ],
  ];
  await mapInOrder(cases, async ([name, noted, change, expected]) => {
    rails = [];
    await mapInOrder(["Account", "User"], (table) => db.query(`DELETE FROM egghead_${table}`));
    await link(101, await member(1, { fields: noted ? NOTED : {} }));
    onRails(2, 102);
    const planned = await plan();
    assert.equal(planned.dry["remove"], 1, name);
    await change();
    const before = expected.removed ? {} : await links();
    assert.deepEqual((await planned.apply()).result, expected, name);
    assert.deepEqual(await links(), before, name);
  });
});

/** Until the script's connection waits for a row lock. MySQL refreshes this
 * table only when nobody has read it for 100 ms. */
async function untilBlocked(id: number, deadline = Date.now() + 10_000): Promise<void> {
  const waiting = await readRows(
    "SELECT 1 FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT' AND trx_mysql_thread_id = ?",
    [id],
  );
  if (waiting.length) return;
  assert.ok(Date.now() < deadline, "The script never waited for the Disconnect");
  await delay(200);
  return untilBlocked(id, deadline);
}

/** Applies while this member's own Disconnect is open, then lets it finish. */
async function duringDisconnect<T>(userId: string, apply: (connect: Connect) => Promise<T>) {
  const browser = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  try {
    await browser.beginTransaction();
    await browser.execute(AUTH_QUERY_FINGERPRINTS.noteGithubDisconnected, ["later", userId]);
    const started = new EventEmitter();
    const thread = once(started, "thread");
    const applying = Promise.allSettled([
      apply(
        connected((connection) => {
          started.emit("thread", connection.threadId);
        }),
      ),
    ]);
    const [id] = z.tuple([z.number()]).parse(await thread);
    await untilBlocked(id);
    await browser.commit();
    const [settled] = await applying;
    if (settled.status === "rejected") throw settled.reason;
    return settled.value;
  } finally {
    await browser.end();
  }
}

void test("a Disconnect under way is waited for, and it wins", async () => {
  await member(1);
  onRails(1, 101);
  const copy = await plan();
  const { result } = await duringDisconnect("member-1", copy.apply);
  assert.deepEqual(result, tally(0, 0, 0, 1));
  assert.deepEqual(await links(), {});
});

void test("so is one by the member a link would move to, and the other keeps it", async () => {
  await shared({}, { pro: true });
  const moving = await plan({ github: 100, to: "member-2" });
  const { result } = await duringDisconnect("member-2", moving.apply);
  assert.deepEqual(result, tally(0, 0, 0, 1));
  assert.deepEqual(await links(), { 100: "1" });
});

void test("a newer Disconnect under way isn't cleared by an older request", async () => {
  await member(1, { fields: NOTED });
  const cleared = await clear();
  await refuses(duringDisconnect("member-1", cleared.apply), "CHANGED_SINCE");
  assert.match(JSON.stringify(await fields()), /later/);
});

void test("an erasure that begins during a copy waits for it, whatever the server's default", async () => {
  await member(1);
  onRails(1, 101);
  const planned = await plan();
  const erasure = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  await erasure.query("SET SESSION innodb_lock_wait_timeout = 1");
  let blocked: unknown;
  try {
    const hook: Hook = async (connection) => {
      await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
      const query = connection.query.bind(connection);
      Object.assign(connection, {
        query: async (sql: string, values?: unknown[]) => {
          if (sql.startsWith(INSERT))
            blocked = await erasure
              .query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'x')", [
                await suppressionHmac(mail(1), KEY),
              ])
              .catch((error: unknown) => z.object({ errno: z.number() }).parse(error).errno);
          return query(sql, values);
        },
      });
    };
    assert.deepEqual((await planned.apply(connected(hook))).result, tally(0, 1));
  } finally {
    await erasure.end();
  }
  assert.equal(blocked, 1205, "the erasure had to wait");
});

/** Fails the nth statement that starts this way, before MySQL sees it. */
const failsOn =
  (start: string, nth: number, error: Error): Hook =>
  (connection) => {
    const query = connection.query.bind(connection);
    let seen = 0;
    Object.assign(connection, {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.startsWith(start) && ++seen === nth) throw error;
        return query(sql, values);
      },
    });
  };
const INSERT = "INSERT INTO egghead_Account";

void test("a run that stops partway is finished by running it again", async () => {
  await mapInOrder([1, 2, 3], (n) => member(n));
  for (const n of [1, 2, 3]) onRails(n, 100 + n);
  const planned = await plan();
  const lost = new Error("synthetic outage quoting member-2@example.invalid");
  await assert.rejects(planned.apply(connected(failsOn(INSERT, 2, lost))));
  assert.deepEqual(await links(), { 101: "1" });
  assert.deepEqual((await planned.apply()).result, tally(0, 2, 1));
  assert.deepEqual(await links(), { 101: "1", 102: "2", 103: "3" });
});

void test("a run can stop between a removal and its copy, and the receipt says how far it got", async () => {
  await link(101, await member(1));
  onRails(1, 110);
  const planned = await plan();
  const { argv, receipt } = await applyArgs(planned);
  const lost = new Error("synthetic outage quoting member-1@example.invalid");
  assert.equal(await printGithubLinks([...argv, ...where], connected(failsOn(INSERT, 1, lost))), 1);
  assert.ok(printed.some((line) => line.includes("UNEXPECTED_FAILURE")));
  assert.deepEqual(await links(), {});
  assert.deepEqual(what(await readReceipt(receipt)), [["remove", "done"]]);
  const again = await planned.apply();
  assert.deepEqual(again.result, tally(0, 1, 1));
  assert.deepEqual(what(again.receipt), [
    ["remove", "already"],
    ["add", "done"],
  ]);
  assert.deepEqual(await links(), { 110: "1" });
});

void test("a deadlock passes over that member, says so, and the next run does it", async () => {
  await mapInOrder([1, 2], (n) => member(n));
  for (const n of [1, 2]) onRails(n, 100 + n);
  const planned = await plan();
  const deadlock = Object.assign(new Error("Deadlock found"), { errno: 1213 });
  const { argv, receipt } = await applyArgs(planned);
  const code = await printGithubLinks([...argv, ...where], connected(failsOn(INSERT, 1, deadlock)));
  assert.deepEqual(
    (await readReceipt(receipt)).slice(1).map((line) => [line["userId"], line["outcome"]]),
    [
      ["member-1", "busy"],
      ["member-2", "done"],
    ],
  );
  assert.equal(code, 1, "something is still undone");
  assert.match(printed.join(), /"busy":1/);
  assert.deepEqual(await links(), { 102: "2" });
  assert.deepEqual((await planned.apply()).result, tally(0, 1, 1));
});

void test("every link and every member is read, past one page and one chunk", async () => {
  const many = Array.from({ length: 1201 }, (_, n) => n + 1);
  await db.query("INSERT INTO egghead_User (id, email, fields) VALUES ?", [
    many.map((n) => [`member-${n}`, mail(n), JSON.stringify({ legacyRailsUserId: `rails-${n}` })]),
  ]);
  await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES ?",
    [many.slice(1).map((n) => [`member-${n}`, "oauth", "github", `github-${9000 + n}`])],
  );
  for (const n of many) onRails(n, 9000 + n);
  assert.deepEqual((await plan()).counts, { "keep.matches": 1200, "add.missing": 1 });
});

// --- Files, people and databases ---------------------------------------------

void test("an export that was cut short, is old, or says nothing changes nothing", async () => {
  await link(101, await member(1));
  onRails(1, 101);
  onRails(2, 102);
  const attempt = async (text: string) => draft(await railsFile(text));
  const whole = exported();
  const [first, second, end] = whole.trim().split("\n");
  await refuses(attempt(`${first}\n${second}\n`), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(`${first}\n${end}\n`), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(`${first}\n${first}\n${end}\n`), "RAILS_EXPORT_INCOMPLETE");
  // One account with two GitHub accounts.
  const other = must(first).replace("github-101", "github-109");
  await refuses(attempt(`${first}\n${other}\n${end}\n`), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(""), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(whole.replace('"rows"', '"lines"')), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt("not json\n"), "INPUT_INVALID");
  const old = new Date(Date.now() - MAX_AGE_MS - 60_000).toISOString();
  await refuses(attempt(exported(old)), "RAILS_EXPORT_EXPIRED");
  rails = [];
  await refuses(attempt(exported()), "RAILS_EXPORT_INCOMPLETE");
});

void test("facts are good for 24 hours, and a time in the future is no good", () => {
  const now = Date.parse("2026-12-25T12:00:00.000Z");
  const at = (offset: number) => new Date(now + offset).toISOString();
  assert.equal(isFresh(at(-MAX_AGE_MS), now), true);
  assert.equal(isFresh(at(-MAX_AGE_MS - 1), now), false);
  assert.equal(isFresh(at(60_000), now), true);
  assert.equal(isFresh(at(600_000), now), false);
  assert.equal(isFresh("not a time", now), false);
});

void test("an apply needs the plan that was read, a second person and a new receipt", async () => {
  await member(1);
  onRails(1, 101);
  const planned = await plan();
  const nothing = async (argv: string[], code: RefusalCode, connect = connected()) => {
    await refuses(run(argv, connect), code);
    assert.deepEqual(await links(), {}, code);
  };
  const { argv, receipt } = await applyArgs(planned);
  const other = { ...planned, sha: "0".repeat(64) };
  await nothing((await applyArgs(other)).argv, "PLAN_MISMATCH");
  await nothing((await applyArgs(planned, "the  MAKER ")).argv, "SECOND_PERSON_REQUIRED");
  await nothing((await applyArgs(planned, " ")).argv, "INPUT_INVALID");
  await nothing(argv.slice(0, -2), "INPUT_INVALID");
  const without = argv.filter((value) => !["--approval-message", "message-1"].includes(value));
  await nothing(without, "INPUT_INVALID");
  await nothing([...without, "--approval-message", "said yes"], "INPUT_INVALID");
  await nothing([...argv, "--site", SITE], "INPUT_INVALID");
  await nothing([...argv, "--made-by", "Someone"], "INPUT_INVALID");
  await nothing(argv, "WRONG_DATABASE", connected(undefined, "e".repeat(64)));
  await writeFile(receipt, "an earlier run\n", { mode: 0o600 });
  await nothing(argv, "INPUT_INVALID");
  assert.equal(await readFile(receipt, "utf8"), "an earlier run\n");

  const text = await readFile(planned.path, "utf8");
  await writeFile(planned.path, text.replace("member-1", "member-2"));
  await nothing((await applyArgs(planned)).argv, "PLAN_MISMATCH");
  await writeFile(planned.path, text);
  await chmod(planned.path, 0o644);
  await nothing((await applyArgs(planned)).argv, "INPUT_INVALID");
});

void test("a plan is as old as what it was made from", async (t) => {
  await member(1);
  onRails(1, 101);
  await member(2, { fields: NOTED });
  const now = Date.now();
  const minute = 60_000;
  const planned = await draft(
    await railsFile(exported(new Date(now - MAX_AGE_MS + 10 * minute).toISOString())),
  );
  const cleared = await clear("member-2");
  t.mock.timers.enable({ apis: ["Date"], now: now + 11 * minute });
  await refuses(planned.apply(), "PLAN_EXPIRED");
  t.mock.timers.setTime(now + 9 * minute);
  assert.deepEqual((await planned.apply()).result, tally(0, 1));
  t.mock.timers.setTime(now + MAX_AGE_MS + 10 * minute);
  await refuses(cleared.apply(), "PLAN_EXPIRED");
  assert.match(JSON.stringify(await fields("member-2")), /githubDisconnectedAt/);
});

void test("once GitHub sign-in is on, links can't be planned or changed, but a note can be cleared", async () => {
  await member(1, { fields: NOTED });
  await member(2);
  onRails(2, 102);
  await link(104, await member(4));
  const planned = await plan();
  githubOn = true;
  await refuses(plan(), "GITHUB_SIGN_IN_ON");
  await refuses(planned.apply(), "GITHUB_SIGN_IN_ON");
  assert.deepEqual(await links(), { 104: "4" });
  siteChecks = 0;
  assert.deepEqual((await (await clear()).apply()).result, { mode: "apply", clearNote: "done" });
  assert.equal(siteChecks, 0);
});

void test("if it comes on during a run, no more links move or are added", async () => {
  await shared({}, { pro: true });
  await link(105, await member(5));
  await member(3);
  onRails(3, 103);
  const planned = await plan({ github: 100, to: "member-2" });
  /** Turns it on once this many links have been changed. */
  const onAfter =
    (changes: number): Hook =>
    (connection) => {
      githubOn = false;
      const commit = connection.commit.bind(connection);
      let seen = 0;
      connection.commit = async () => {
        await commit();
        githubOn = ++seen === changes;
      };
    };
  await refuses(planned.apply(connected(onAfter(1))), "GITHUB_SIGN_IN_ON");
  assert.deepEqual(await links(), { 100: "1" }, "removed, but not moved");
  await refuses(planned.apply(connected(onAfter(2))), "GITHUB_SIGN_IN_ON");
  assert.deepEqual(await links(), { 100: "2" }, "moved, but nothing added");
});

void test("whether GitHub sign-in is on comes from the site, and no clear answer stops the run", async () => {
  const email = { postmark: { id: "postmark" } };
  let answer: [status: number, body: string] = [200, ""];
  const site = createServer((request, response) => {
    const listing = request.url === "/api/auth/providers";
    // Following a redirect would find a good list with no GitHub in it.
    const [status, body] = listing ? answer : [200, JSON.stringify(email)];
    response.writeHead(status, { location: "/elsewhere" }).end(body);
  }).listen(0, "127.0.0.1");
  await once(site, "listening");
  const { port } = z.object({ port: z.number() }).parse(site.address());
  const origin = `http://127.0.0.1:${port}`;
  try {
    answer = [200, JSON.stringify(email)];
    assert.equal(await readGithubIsOn(origin), false);
    answer = [200, JSON.stringify({ ...email, github: { id: "github" } })];
    assert.equal(await readGithubIsOn(origin), true);
    // The operator's own connection asks the site too.
    const options = { database: schema, branch: "local", apply: false, site: origin };
    const deps = await connectFromEnvironment(options);
    await deps.db.end();
    assert.equal(await deps.githubIsOn(origin), true);
    await mapInOrder(
      [
        [404, JSON.stringify(email)],
        [302, ""],
        [200, "<html>"],
        [200, "{}"],
        [200, "null"],
        [200, '{"message":"no"}'],
      ] satisfies [number, string][],
      async (unclear) => {
        answer = unclear;
        await refuses(readGithubIsOn(origin), "SITE_UNREADABLE");
      },
    );
  } finally {
    site.close();
  }
  await refuses(readGithubIsOn(origin), "SITE_UNREADABLE");
});

void test("a dry run needs only a login that can read, and says which it is", async () => {
  await member(1);
  onRails(1, 101);
  await member(2, { fields: NOTED });
  const reader = `reader_${process.pid}`;
  await admin.query(`CREATE USER '${reader}'@'%' IDENTIFIED BY 'synthetic'`);
  try {
    await admin.query(`GRANT SELECT ON \`${schema}\`.* TO '${reader}'@'%'`);
    const url = new URL(schemaUrl.href);
    url.username = reader;
    url.password = "synthetic";
    const readOnly = connected(undefined, undefined, url);
    const planned = await draft(await railsFile(), readOnly);
    assert.equal(planned.dry["add"], 1);
    await clear("member-2", readOnly);
    const options = { database: schema, branch: "local" };
    assert.deepEqual(asked, [
      { ...options, apply: false, site: SITE },
      { ...options, apply: false, site: null },
    ]);
    await assert.rejects(planned.apply(readOnly), /denied/);
    assert.deepEqual(asked[2], { ...options, apply: true, site: SITE });
    assert.deepEqual(await links(), {});
  } finally {
    await admin.query(`DROP USER '${reader}'@'%'`);
  }
});

const never: Connect = async () => assert.fail("It connected");
void test("the wrong files or flags are refused before anything is read", async () => {
  onRails(1, 101);
  const file1 = await privateFile("rails.jsonl", exported());
  const request = await privateFile(
    "r.json",
    JSON.stringify({ version: 1, userId: "member-1", supportReference: "case-9" }),
  );
  const people = ["--made-by", "The Maker", "--plan", join(await dir(), "plan.json")];
  const tail = [...people, "--site", SITE];
  const attempts = [
    ["--rails", file1, ...tail.slice(2)],
    ["--rails", file1, ...people],
    ["--rails", file1, ...people, "--site", `${SITE}/login`],
    ["--rails", file1, ...people, "--site", "http://web.example.invalid"],
    ["--rails", file1, ...people, "--site", "web.example.invalid"],
    ["--rails", file1, "--clear-note", file1, ...tail],
    [...tail],
    ["--decisions", file1, "--clear-note", file1, ...people],
    ["--clear-note", request, ...tail],
    ["--rails", file1, "--decisions", file1, ...tail],
    ["--rails", join(root, "missing.jsonl"), ...tail],
    ["--rails", file1, "--approved-by", "An Approver", ...tail],
  ];
  await mapInOrder(attempts, (argv) => refuses(run(argv, never), "INPUT_INVALID"));
  const twice = { github: "100", userId: "member-1", supportReference: "case-1" };
  const decisions = await privateFile(
    "d.json",
    JSON.stringify({ version: 1, decisions: [twice, { ...twice, userId: "member-2" }] }),
  );
  const argv = ["--rails", file1, "--decisions", decisions, ...tail];
  await refuses(run(argv, never), "INPUT_INVALID");
});

void test("what it prints is counts and codes, for a refusal and a crash too", async () => {
  await member(1);
  onRails(1, 101);
  const file1 = await privateFile("rails.jsonl", exported());
  const argv = ["--rails", file1, "--site", SITE, "--made-by", "The Maker", ...where, "--plan"];
  const crash = new Error("synthetic outage quoting member-1@example.invalid");
  assert.equal(await printGithubLinks([...argv, join(await dir(), "p")], connected()), 0);
  assert.equal(await printGithubLinks([...argv, "relative"], connected()), 1);
  const broken = connected(failsOn("SELECT", 1, crash));
  assert.equal(await printGithubLinks([...argv, join(await dir(), "p")], broken), 1);
  assert.ok(printed.some((line) => line.includes("UNEXPECTED_FAILURE")));
  const { argv: applying, receipt } = await applyArgs(await plan());
  assert.equal(await printGithubLinks([...applying, ...where], connected()), 0);
  assert.match(printed.at(-1) ?? "", /"added":1/);
  assert.equal((await stat(receipt)).mode & 0o777, 0o600, "the receipt is private");
});

void test("the operator's login: right database, right key, and a second yes to write", async () => {
  const connect = async (options: Partial<Parameters<Connect>[0]> = {}) => {
    const deps = await connectFromEnvironment({
      database: schema,
      branch: "local",
      apply: false,
      site: SITE,
      ...options,
    });
    await deps.db.end();
    return deps.target;
  };
  const target = await connect();
  assert.equal(target, await connect());
  assert.notEqual(target, await connect({ branch: "other" }));
  await refuses(connect({ database: "another" }), "WRONG_DATABASE");
  await refuses(connect({ apply: true }), "APPROVAL_REQUIRED");
  process.env["EGGHEAD_GITHUB_LINKS_APPROVED"] = "true";
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "another-key";
  try {
    assert.equal(
      await connect({ apply: true }).catch(String),
      "GithubLinksRefused: github_links_refused: KEY_MISMATCH",
    );
    process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
    assert.equal(await connect({ apply: true }), target);
  } finally {
    process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
    delete process.env["EGGHEAD_GITHUB_LINKS_APPROVED"];
  }
});

const fromProduction = (site: string | null) =>
  connectFromEnvironment({ database: "synthetic", branch: "local", apply: false, site });
void test("the production database takes only the production site's word", async () => {
  const kept = { ...process.env };
  process.env["EGGHEAD_RUNTIME"] = "production";
  process.env["DATABASE_URL"] = "mysql://nobody:nothing@synthetic.connect.psdb.cloud/synthetic";
  // Missing on purpose: past the site, this stops it before it connects.
  delete process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  try {
    await refuses(fromProduction("https://preview.example.invalid"), "WRONG_SITE");
    await mapInOrder(["https://egghead-web.vercel.app", "https://egghead.io", null], (site) =>
      refuses(fromProduction(site), "INPUT_INVALID"),
    );
  } finally {
    Object.assign(process.env, kept);
  }
});

// --- Clearing one member's note ----------------------------------------------

const clear = async (userId = "member-1", connect = connected()) =>
  draft(
    [
      "--clear-note",
      await privateFile(
        "r.json",
        JSON.stringify({ version: 1, userId, supportReference: "case-9" }),
      ),
    ],
    connect,
  );
const fields = async (userId = "member-1") =>
  (await readRows("SELECT fields FROM egghead_User WHERE id = ?", [userId]))[0]?.["fields"];

void test("clearing a note takes out that one key, for that one member", async () => {
  await member(1, { fields: NOTED });
  await member(2, { fields: NOTED });
  await signIn("member-1");
  const cleared = await clear();
  assert.deepEqual(cleared.dry, { mode: "dry-run", planSha256: cleared.sha, clearNote: 1 });
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "rails-1", ...NOTED });
  const { result, receipt } = await cleared.apply();
  assert.deepEqual(result, { mode: "apply", clearNote: "done" });
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "rails-1" });
  assert.deepEqual(await fields("member-2"), {
    kept: "yes",
    legacyRailsUserId: "rails-2",
    ...NOTED,
  });
  assert.equal((await readRows("SELECT 1 FROM egghead_Session")).length, 1);
  assert.deepEqual(await links(), {}, "it gives back no link");
  const { at, ...line } = receipt[1] ?? {};
  assert.ok(at);
  assert.deepEqual(line, {
    action: "clearNote",
    outcome: "done",
    userId: "member-1",
    note: JSON.stringify(NOTED.githubDisconnectedAt),
    supportReference: "case-9",
  });
  assert.deepEqual(
    [receipt[0]?.["madeBy"], receipt[0]?.["approvedBy"]],
    ["The Maker", "An Approver"],
  );
  assert.deepEqual((await cleared.apply()).result, { mode: "apply", clearNote: "already" });
});

void test("any value counts as a note, even null", async () => {
  await member(1, { fields: { githubDisconnectedAt: null } });
  assert.deepEqual((await (await clear()).apply()).result, { mode: "apply", clearNote: "done" });
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "rails-1" });
});

void test("a note can't be cleared by its maker, after a newer Disconnect, or for the erased", async () => {
  await member(1, { fields: NOTED });
  const cleared = await clear();
  await refuses(run((await applyArgs(cleared, "The Maker")).argv), "SECOND_PERSON_REQUIRED");
  await db.execute(AUTH_QUERY_FINGERPRINTS.noteGithubDisconnected, ["later", "member-1"]);
  await refuses(cleared.apply(), "CHANGED_SINCE");
  assert.match(JSON.stringify(await fields()), /later/);

  const again = await clear();
  await suppress(mail(1));
  await refuses(again.apply(), "ADDRESS_SUPPRESSED");
  await refuses(clear(), "ADDRESS_SUPPRESSED");
  await db.query("DELETE FROM egghead_ErasureSuppression");
  const set = (sql: string) => db.query(`UPDATE egghead_User SET ${sql} WHERE id = 'member-1'`);
  await set("fields = JSON_SET(fields, '$.isBanned', true)");
  await refuses(again.apply(), "ACCOUNT_BANNED");
  await refuses(clear(), "ACCOUNT_BANNED");
  await set("email = 'erased@users.invalid'");
  await refuses(again.apply(), "ACCOUNT_ERASED");
  await db.query("DELETE FROM egghead_User");
  await refuses(again.apply(), "ACCOUNT_NOT_FOUND");
  await writeFile(again.path, (await readFile(again.path, "utf8")).replace("member-1", "member-2"));
  await refuses(again.apply(), "PLAN_MISMATCH");
  await refuses(clear("member-9"), "ACCOUNT_NOT_FOUND");
  await member(2);
  await refuses(clear("member-2"), "NO_NOTE");
  await member(3, { fields: NOTED, role: "banned" });
  await refuses(clear("member-3"), "ACCOUNT_BANNED");
  await member(4, { fields: NOTED, email: "erased@users.invalid" });
  await refuses(clear("member-4"), "ACCOUNT_ERASED");
});

void test("a cleared note lets the next links run copy the link again", async () => {
  await member(1, { fields: NOTED });
  onRails(1, 101);
  assert.equal((await plan()).dry["add"], 0);
  await (await clear()).apply();
  assert.deepEqual((await (await plan()).apply()).result, tally(0, 1));
});

// --- Undoing one change ------------------------------------------------------

/** The runbook's own SQL, so its steps and these tests can't drift apart: the
 * statements that make the change, the check that comes after them, and what
 * to do once that returns no rows. */
async function runbookSql(heading: string, values: Record<string, string>) {
  const runbook = await file("../docs/runbooks/github-links.md");
  const section = must(must(runbook.split(`#### ${heading}\n`)[1]).split(/^#{2,4} /m)[0]);
  const blocks = section
    .split("```sql")
    .slice(1)
    .map((block) => {
      const sql = Object.entries(values).reduce(
        (text, [word, value]) => text.replaceAll(`'${word}'`, () => db.escape(value)),
        must(block.split("```")[0]),
      );
      assert.doesNotMatch(sql, /'[A-Z]+_[A-Z0-9]+'/, "a value was left out");
      return sql
        .split(";")
        .map((text) => ({
          sql: text.replaceAll(/--.*$/gm, "").trim(),
          changesOne: text.includes("-- must change 1 row"),
        }))
        .filter((statement) => statement.sql);
    });
  assert.equal(blocks.length, 2);
  const [check, ...finish] = must(blocks[1]);
  return { change: must(blocks[0]), check: must(check).sql, finish };
}
/** Does what the runbook says, `ROLLBACK` included. Returns who has the link after it. */
async function followRunbook(heading: string, values: Record<string, string>) {
  const { change, check, finish } = await runbookSql(heading, values);
  try {
    await mapInOrder(change, async ({ sql, changesOne }) => {
      const [result] = await db.query(sql);
      if (changesOne) assert.equal(written.parse(result).affectedRows, 1, "must change 1 row");
    });
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  const holders = (await readRows(check)).map((row) => row["userId"]);
  if (holders.length === 0) await mapInOrder(finish, ({ sql }) => db.query(sql));
  return holders;
}
const written = z.object({ affectedRows: z.number() });
const signedIn = async () =>
  (await readRows("SELECT userId FROM egghead_Session ORDER BY userId")).map(
    (row) => row["userId"],
  );
const storedLinks = () => readRows("SELECT * FROM egghead_Account ORDER BY providerAccountId");
const noteRequest = async (userId: string) => [
  "--clear-note",
  await privateFile(
    "request.json",
    JSON.stringify({ version: 1, userId, supportReference: "case-7" }),
  ),
];
const TAKE_OUT = "Take out a link that shouldn't have been added";
const PUT_BACK = "Put back a link that shouldn't have been removed";
/** Whatever a client compares text with, the runbook has to work. */
const COLLATIONS = ["utf8mb4_0900_ai_ci", "utf8mb4_unicode_ci", "utf8mb4_general_ci"];
const withEachCollation = async (work: () => Promise<void>) => {
  await mapInOrder(COLLATIONS, async (collation) => {
    await db.query(`SET NAMES utf8mb4 COLLATE ${collation}`);
    await work();
  });
};

void test("before the switch, a wrong link is undone on Rails and stays undone", async () => {
  await member(1);
  onRails(1, 101);
  await link(109, await member(9));
  onRails(9, 109);
  await (await plan()).apply();
  assert.deepEqual(await links(), { 101: "1", 109: "9" });
  rails = rails.filter((row) => row.id !== "rails-1");
  assert.deepEqual((await (await plan()).apply()).result, tally(1, 0));
  assert.deepEqual(await links(), { 109: "9" });
  assert.deepEqual((await plan()).counts, { "keep.matches": 1 });
});

void test("before the switch, a link that a decision gave needs that line taken out", async () => {
  await member(1);
  await member(2);
  onRails(1, 101);
  onRails(2, 101);
  const decided = { github: 101, to: "member-1" };
  assert.deepEqual((await (await plan(decided)).apply()).result, tally(0, 1));
  rails = rails.filter((row) => row.id !== "rails-1");
  const withLine = await plan(decided);
  assert.deepEqual(withLine.people, ["101 decisionRefused"]);
  assert.deepEqual((await withLine.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), { 101: "1" });
  const without = await plan();
  assert.deepEqual(without.counts, { "remove.goneFromRails": 1, "add.missing": 1 });
  assert.deepEqual((await without.apply()).result, tally(1, 1));
  assert.deepEqual(await links(), { 101: "2" });
});

void test("before the switch, a link that was wrongly removed comes back from Rails", async () => {
  await link(101, await member(1));
  onRails(9, 109);
  // This one turned GitHub off here, and Rails still has it.
  await link(102, await member(2, { fields: NOTED }));
  onRails(2, 102);
  assert.deepEqual((await (await plan()).apply()).result, tally(2, 0));
  onRails(1, 101);
  const again = await plan();
  assert.deepEqual(again.counts, { "add.missing": 1, "skip.disconnected": 1, "skip.notHere": 1 });
  assert.deepEqual((await again.apply()).result, tally(0, 1));
  await (await draft(await noteRequest("member-2"))).apply();
  assert.deepEqual((await (await plan()).apply()).result, tally(0, 1));
  assert.deepEqual(await links(), { 101: "1", 102: "2" });
});

void test("the runbook takes out one added link and signs that member out", async () => {
  await member(1);
  onRails(1, 101);
  await link(109, await member(9));
  onRails(9, 109);
  await signIn("member-9");
  await withEachCollation(async () => {
    const { receipt } = await (await plan()).apply();
    await signIn("member-1");
    const { userId, github } = must(receipt[1]);
    const values = { USER_ID: String(userId), GITHUB_ID: String(github) };
    assert.deepEqual(await followRunbook(TAKE_OUT, values), []);
    assert.deepEqual(await links(), { 109: "9" });
    assert.deepEqual(await signedIn(), ["member-9"]);
  });
  // With a token, it isn't one that this tool added.
  await link(101, "member-1", "synthetic-token");
  await signIn("member-1");
  const values = { USER_ID: "member-1", GITHUB_ID: "github-101" };
  await assert.rejects(followRunbook(TAKE_OUT, values), /must change 1 row/);
  // Someone else's GitHub account, so this member keeps their own.
  const mixedUp = { ...values, USER_ID: "member-9" };
  await assert.rejects(followRunbook(TAKE_OUT, mixedUp), /must change 1 row/);
  assert.deepEqual(await links(), { 101: "1", 109: "9" });
  assert.deepEqual(await signedIn(), ["member-1", "member-9"]);
});

void test("the check after a take-out shows a link that a lost connection left behind", async () => {
  await link(101, await member(1));
  await signIn("member-1");
  const values = { USER_ID: "member-1", GITHUB_ID: "github-101" };
  const { change, check } = await runbookSql(TAKE_OUT, values);
  const taken = change.findIndex(({ changesOne }) => changesOne) + 1;
  const lost = await mysql.createConnection({ uri: schemaUrl.href });
  await mapInOrder(change.slice(0, taken), ({ sql }) => lost.query(sql));
  lost.destroy();
  // A client that connects again by itself carries on with the rest, and it all succeeds.
  await mapInOrder(change.slice(taken), ({ sql }) => db.query(sql));
  assert.deepEqual(await signedIn(), []);
  assert.deepEqual(await readRows(check), [{ userId: "member-1" }]);
});

void test("a sign-in that had already begun doesn't outlast the take-out", async () => {
  await link(101, await member(1));
  await signIn("member-1");
  const values = { USER_ID: "member-1", GITHUB_ID: "github-101" };
  const { change, check, finish } = await runbookSql(TAKE_OUT, values);
  assert.equal(must(change.at(-1)).sql, "COMMIT");
  const signingIn = await mysql.createConnection({ uri: schemaUrl.href });
  try {
    await mapInOrder(change.slice(0, -1), ({ sql }) => db.query(sql));
    // It found the link before, and stores its session under the same lock.
    await signingIn.query("START TRANSACTION");
    const waiting = signingIn.query("SELECT id FROM egghead_User WHERE id = 'member-1' FOR UPDATE");
    await db.query("COMMIT");
    await waiting;
    await signingIn.query(
      "INSERT INTO egghead_Session (sessionToken, userId, expires) VALUES ('session-member-1', 'member-1', UTC_TIMESTAMP())",
    );
    await signingIn.query("COMMIT");
  } finally {
    await signingIn.end();
  }
  assert.deepEqual(await readRows(check), []);
  assert.deepEqual(await signedIn(), ["member-1"]);
  await mapInOrder(finish, ({ sql }) => db.query(sql));
  assert.deepEqual(await signedIn(), []);
});

void test("the runbook takes a wrongly moved link from the member who got it", async () => {
  await link(100, await member(1));
  onRails(1, 100);
  onRails(2, 100);
  const moved = await plan({ github: 100, to: await member(2) });
  const { receipt } = await moved.apply();
  const { action, outcome: result, userId, github } = must(receipt[1]);
  assert.deepEqual([action, result, userId], ["move", "done", "member-2"]);
  await signIn("member-1");
  await signIn("member-2");
  const values = { USER_ID: String(userId), GITHUB_ID: String(github) };
  assert.deepEqual(await followRunbook(TAKE_OUT, values), []);
  assert.deepEqual(await links(), {});
  assert.deepEqual(await signedIn(), ["member-1"]);
});

void test("a plan or a receipt that is already there is never written over", async () => {
  await member(1, { fields: NOTED });
  const stored = await fields("member-1");
  const request = await noteRequest("member-1");
  const drafted = await draft(request);
  const plannedText = await readFile(drafted.path, "utf8");
  await refuses(
    run([...request, "--made-by", "The Maker", "--plan", drafted.path]),
    "INPUT_INVALID",
  );
  assert.equal(await readFile(drafted.path, "utf8"), plannedText);
  const { argv, receipt } = await applyArgs(drafted);
  await writeFile(receipt, "an earlier receipt", { mode: 0o600 });
  await refuses(run(argv), "INPUT_INVALID");
  assert.equal(await readFile(receipt, "utf8"), "an earlier receipt");
  assert.deepEqual(await fields("member-1"), stored, "and nothing changes");
});

void test("the runbook puts back the same link, unless the member has changed", async () => {
  await link(101, await member(1));
  await link(109, await member(9));
  onRails(9, 109);
  const before = await storedLinks();
  const planned = await plan();
  await planned.apply();
  assert.ok(planned.file.format === "egghead-github-links/v1");
  const gone = must(planned.file.removals[0]);
  const putBack = () =>
    followRunbook(PUT_BACK, {
      USER_ID: gone.userId,
      GITHUB_ID: gone.github,
      RAILS_ID: gone.railsId,
      EMAIL_SHA256: gone.emailSha256,
    });
  const change = (set: string, ...values: string[]) =>
    db.query(`UPDATE egghead_User SET ${set} WHERE id = 'member-1'`, values);

  await change("fields = JSON_SET(fields, '$.githubDisconnectedAt', 'x')");
  await assert.rejects(putBack(), /must change 1 row/, "they turned GitHub off");
  await change("fields = JSON_REMOVE(fields, '$.githubDisconnectedAt'), email = ?", mail(7));
  await assert.rejects(putBack(), /must change 1 row/, "their address changed");
  await change("email = ?, fields = JSON_SET(fields, '$.legacyRailsUserId', 'rails-8')", mail(1));
  await assert.rejects(putBack(), /must change 1 row/, "another Rails account");
  await change("fields = JSON_SET(fields, '$.legacyRailsUserId', 'rails-1')");
  await link(150, "member-1");
  await assert.rejects(putBack(), /must change 1 row/, "they have another GitHub account");
  await db.query("DELETE FROM egghead_Account WHERE providerAccountId = 'github-150'");
  await link(101, await member(2));
  await assert.rejects(putBack(), { errno: 1062 }, "someone else has it");

  await withEachCollation(async () => {
    await db.query("DELETE FROM egghead_Account WHERE providerAccountId = 'github-101'");
    assert.deepEqual(await putBack(), ["member-1"]);
    assert.deepEqual(await storedLinks(), before);
  });
});

void test("the check before putting a link back tells who can't have it", async () => {
  const check = async (userId: string) => draft(await noteRequest(userId));
  await refuses(check(await member(1)), "NO_NOTE");
  await member(2);
  await suppress(mail(2));
  await refuses(check("member-2"), "ADDRESS_SUPPRESSED");
  await refuses(check(await member(3, { role: "banned" })), "ACCOUNT_BANNED");
  await refuses(check(await member(4, { fields: { isBanned: true } })), "ACCOUNT_BANNED");
  await refuses(check(await member(5, { email: "erased@users.invalid" })), "ACCOUNT_ERASED");
  // It writes a plan: they turned GitHub off.
  assert.equal((await check(await member(6, { fields: NOTED }))).dry.mode, "dry-run");
});
