// GitHub links on real MySQL 8. Creates and drops its own loopback *_test schema
// from the live-schema fixture and the reviewed sign-up DDL.
// GITHUB_LINKS_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm github:links:mysql-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, beforeEach, test } from "node:test";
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

/** Everything the script prints, and every refusal it throws, is checked. */
const PERSONAL = /@|Synthetic|member-|case-|Maker|Approver/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);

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

// --- Two sites --------------------------------------------------------------

type RailsAccount = {
  id: string;
  github: string;
  email: string;
  pro?: boolean;
  recent?: boolean;
  banned?: boolean;
};
let rails: RailsAccount[] = [];
beforeEach(async () => {
  rails = [];
  printed.length = 0;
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
        ...(options.rails === null ? {} : { legacyRailsUserId: String(n) }),
        ...options.fields,
      }),
    ],
  );
  return userId;
}
/** Rails account n, with a GitHub account. */
const onRails = (n: number, github: number, options: Partial<RailsAccount> = {}) =>
  void rails.push({ id: String(n), github: String(github), email: mail(n), ...options });
const link = (github: number, userId: string, token: string | null = null) =>
  db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId, access_token) VALUES (?, 'oauth', 'github', ?, ?)",
    [userId, String(github), token],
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
/** Every GitHub link here, as github → member number or id. */
async function links() {
  const rows = await readRows(
    "SELECT providerAccountId, userId FROM egghead_Account WHERE provider = 'github' ORDER BY CAST(providerAccountId AS UNSIGNED)",
  );
  return Object.fromEntries(
    rows.map((row) => [row["providerAccountId"], String(row["userId"]).replace("member-", "")]),
  );
}

// --- Running the script ----------------------------------------------------

type Hook = (connection: Connection) => void;
const connected =
  (hook: Hook = () => undefined, target = "f".repeat(64)): Connect =>
  async () => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
    hook(connection);
    return { db: connection, target, hash: (email) => suppressionHmac(email, KEY) };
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
      emailSha256: emailSha256(email),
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
type Drafted = { path: string; sha: string };
const applyArgs = async ({ path, sha }: Drafted, approver = "An Approver") => {
  const receipt = join(await dir(), "receipt.jsonl");
  const argv = ["--apply", "--plan", path, "--expect-plan", sha, "--approved-by", approver];
  return { argv: [...argv, "--receipt", receipt], receipt };
};
async function draft(source: string[]) {
  const path = join(await dir(), "plan.json");
  const dry = await run([...source, "--made-by", "The Maker", "--plan", path]);
  assert.equal(dry.mode, "dry-run");
  const drafted = { path, sha: dry.planSha256 ?? "" };
  return {
    ...drafted,
    dry,
    file: planSchema.parse(JSON.parse(await readFile(path, "utf8"))),
    apply: async (connect = connected()) => {
      const { argv, receipt } = await applyArgs(drafted);
      const result = await run(argv, connect);
      const lines = (await readFile(receipt, "utf8")).trim().split("\n");
      return {
        result,
        receipt: lines.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line))),
      };
    },
  };
}
type Answer = { github: number; to: string };
/** A dry run over both sites as they are now. */
async function plan(...answers: Answer[]) {
  const decisions = answers.map(({ github, to }) => ({
    github: String(github),
    userId: to,
    supportReference: "case-7",
  }));
  const drafted = await draft([
    "--rails",
    await privateFile("rails.jsonl", exported()),
    ...(answers.length
      ? ["--decisions", await privateFile("d.json", JSON.stringify({ version: 1, decisions }))]
      : []),
  ]);
  assert.ok(drafted.file.format === "egghead-github-links/v1");
  const { people, counts } = drafted.file;
  return {
    ...drafted,
    counts,
    people: people.map((entry) => `${entry.github} ${entry.why}`),
    cases: people,
  };
}
const tally = (removed: number, added: number, already = 0, skipped = 0) => ({
  mode: "apply",
  removed,
  added,
  already,
  skipped,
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
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES ('member-2', 'oauth', 'egghead', '102')",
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
  const [copied] = await readRows("SELECT * FROM egghead_Account WHERE providerAccountId = '103'");
  const { userId, type, provider, providerAccountId, ...rest } = copied ?? {};
  assert.deepEqual(
    [userId, type, provider, providerAccountId],
    ["member-3", "oauth", "github", "103"],
  );
  assert.deepEqual(new Set(Object.values(rest)), new Set([null]));
  // Another provider's link with the same number is left alone.
  assert.equal(
    (await readRows("SELECT 1 FROM egghead_Account WHERE provider = 'egghead'")).length,
    1,
  );

  assert.deepEqual((await first.apply()).result, tally(0, 0, 4), "the same plan again is safe");
  const second = await plan();
  assert.deepEqual([second.dry["remove"], second.dry["add"]], [0, 0]);
});

void test("the receipt says who made and approved it, and what happened to each member", async () => {
  await link(102, await member(2));
  await member(3);
  onRails(3, 103);
  const planned = await plan();
  const { receipt } = await planned.apply();
  const [head, ...lines] = receipt;
  assert.deepEqual(
    [head?.["madeBy"], head?.["approvedBy"], head?.["planSha256"]],
    ["The Maker", "An Approver", planned.sha],
  );
  const { at, ...removed } = lines[0] ?? {};
  assert.ok(z.iso.datetime().safeParse(at).success);
  assert.deepEqual(removed, {
    action: "remove",
    outcome: "done",
    userId: "member-2",
    github: "102",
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
    "103 unexplained",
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
      pro: false,
      recentOnRails: false,
      signedInHere: false,
    },
  ]);
  assert.deepEqual((await planned.apply()).result, tally(0, 0));
  assert.deepEqual(await links(), before);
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
  onRails(1, 110, { email: "moved@example.invalid" });
  const planned = await plan();
  assert.deepEqual(planned.people, ["101 emailDiffers", "110 emailDiffers"]);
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
  await shared({ recent: true }, { pro: true });
  await signIn("member-1");
  const planned = await plan();
  assert.deepEqual(planned.people, ["100 sharedProElsewhere"]);
  assert.deepEqual(
    planned.cases[0]?.accounts.map((account) => [account.userId, account.linked, account.pro]),
    [
      ["member-1", true, false],
      ["member-2", false, true],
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
  assert.deepEqual(moved.counts, { "remove.decided": 1, "add.decided": 1 });
  const { result, receipt } = await moved.apply();
  assert.deepEqual(result, tally(1, 1));
  assert.deepEqual(await links(), { 100: "2" });
  assert.deepEqual(
    receipt.slice(1).map((line) => line["supportReference"]),
    ["case-7", "case-7"],
  );
  assert.deepEqual((await plan({ github: 100, to: "member-2" })).counts, {
    "keep.decided": 1,
    "skip.linkedToAnother": 1,
  });
});

void test("a person's answer is refused for a member who can't have it, and nothing moves", async () => {
  const cases: [string, () => Promise<unknown>, number?][] = [
    [
      "not on their Rails account",
      async () => void (rails[1] = { ...must(rails[1]), github: "9" }),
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
const must = <T>(value: T | undefined): T => {
  assert.ok(value !== undefined);
  return value;
};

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
  const set = (sql: string) => () => db.query(`UPDATE egghead_User SET ${sql}`);
  const changes: [string, () => Promise<unknown>][] = [
    ["disconnected", set("fields = JSON_SET(fields, '$.githubDisconnectedAt', 'now')")],
    ["suppressed", () => suppress(mail(1))],
    ["erased", set("email = 'erased@users.invalid'")],
    ["another address", set("email = 'new@example.invalid'")],
    ["banned", set("role = 'banned'")],
    ["banned by field", set("fields = JSON_SET(fields, '$.isBanned', true)")],
    ["another Rails account", set("fields = JSON_SET(fields, '$.legacyRailsUserId', '9')")],
    ["gone", () => db.query("DELETE FROM egghead_User")],
    ["linked to another GitHub", () => link(109, "member-1")],
    ["the GitHub is taken", () => link(101, "member-other")],
  ];
  await mapInOrder(changes, async ([name, change]) => {
    rails = [];
    await mapInOrder(["Account", "User", "ErasureSuppression"], (table) =>
      db.query(`DELETE FROM egghead_${table}`),
    );
    await member(1);
    onRails(1, 101);
    const planned = await plan();
    await change();
    const before = await links();
    assert.deepEqual((await planned.apply()).result, tally(0, 0, 0, 1), name);
    assert.deepEqual(await links(), before, name);
  });
});

void test("a removal is checked again too", async () => {
  const cases: [string, boolean, () => Promise<unknown>, object][] = [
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
  ];
  await mapInOrder(cases, async ([name, noted, change, expected]) => {
    rails = [];
    await mapInOrder(["Account", "User"], (table) => db.query(`DELETE FROM egghead_${table}`));
    await link(101, await member(1, { fields: noted ? NOTED : {} }));
    onRails(2, 102);
    const planned = await plan();
    assert.equal(planned.dry["remove"], 1, name);
    await change();
    const before = await links();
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

void test("a Disconnect under way is waited for, and it wins", async () => {
  await member(1);
  onRails(1, 101);
  const planned = await plan();
  const member1 = await mysql.createConnection({ uri: schemaUrl.href, timezone: "Z" });
  try {
    await member1.beginTransaction();
    await member1.execute(AUTH_QUERY_FINGERPRINTS.noteGithubDisconnected, ["now", "member-1"]);
    const started = new EventEmitter();
    const thread = once(started, "thread");
    const applying = planned.apply(
      connected((connection) => {
        started.emit("thread", connection.threadId);
      }),
    );
    const [id] = z.tuple([z.number()]).parse(await thread);
    await untilBlocked(id);
    await member1.commit();
    assert.deepEqual((await applying).result, tally(0, 0, 0, 1));
    assert.deepEqual(await links(), {});
  } finally {
    await member1.end();
  }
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

void test("a deadlock skips that member, says so, and the next run does it", async () => {
  await mapInOrder([1, 2], (n) => member(n));
  for (const n of [1, 2]) onRails(n, 100 + n);
  const planned = await plan();
  const deadlock = Object.assign(new Error("Deadlock found"), { errno: 1213 });
  const { argv } = await applyArgs(planned);
  const code = await printGithubLinks([...argv, ...where], connected(failsOn(INSERT, 1, deadlock)));
  assert.equal(code, 1, "something is still undone");
  assert.deepEqual(await links(), { 102: "2" });
  assert.deepEqual((await planned.apply()).result, tally(0, 1, 1));
});

void test("every link and every member is read, past one page and one chunk", async () => {
  const many = Array.from({ length: 1201 }, (_, n) => n + 1);
  await db.query("INSERT INTO egghead_User (id, email, fields) VALUES ?", [
    many.map((n) => [`member-${n}`, mail(n), JSON.stringify({ legacyRailsUserId: String(n) })]),
  ]);
  await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES ?",
    [many.slice(1).map((n) => [`member-${n}`, "oauth", "github", String(9000 + n)])],
  );
  for (const n of many) onRails(n, 9000 + n);
  assert.deepEqual((await plan()).counts, { "keep.matches": 1200, "add.missing": 1 });
});

// --- Files, people and databases ---------------------------------------------

void test("an export that was cut short, is old, or says nothing changes nothing", async () => {
  await link(101, await member(1));
  onRails(1, 101);
  onRails(2, 102);
  const attempt = async (text: string) =>
    draft(["--rails", await privateFile("rails.jsonl", text)]);
  const whole = exported();
  const [first, second, end] = whole.trim().split("\n");
  await refuses(attempt(`${first}\n${second}\n`), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(`${first}\n${end}\n`), "RAILS_EXPORT_INCOMPLETE");
  await refuses(attempt(`${first}\n${first}\n${end}\n`), "RAILS_EXPORT_INCOMPLETE");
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

void test("a plan is as old as the Rails export it came from", async () => {
  await member(1);
  onRails(1, 101);
  const takenAt = new Date(Date.now() - MAX_AGE_MS + 1500).toISOString();
  const planned = await draft(["--rails", await privateFile("rails.jsonl", exported(takenAt))]);
  await delay(1600);
  await refuses(planned.apply(), "PLAN_EXPIRED");
  assert.deepEqual(await links(), {});
});

const never: Connect = async () => assert.fail("It connected");
void test("the wrong files or flags are refused before anything is read", async () => {
  onRails(1, 101);
  const file1 = await privateFile("rails.jsonl", exported());
  const tail = ["--made-by", "The Maker", "--plan", join(await dir(), "plan.json")];
  const attempts = [
    ["--rails", file1, ...tail.slice(2)],
    ["--rails", file1, "--clear-note", file1, ...tail],
    [...tail],
    ["--decisions", file1, "--clear-note", file1, ...tail],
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
  const argv = ["--rails", file1, "--made-by", "The Maker", ...where, "--plan"];
  const crash = new Error("synthetic outage quoting member-1@example.invalid");
  assert.equal(await printGithubLinks([...argv, join(await dir(), "p")], connected()), 0);
  assert.equal(await printGithubLinks([...argv, "relative"], connected()), 1);
  const broken = connected(failsOn("SELECT", 1, crash));
  assert.equal(await printGithubLinks([...argv, join(await dir(), "p")], broken), 1);
  assert.ok(printed.some((line) => line.includes("UNEXPECTED_FAILURE")));
  printed.forEach(namesNobody);
});

void test("the operator's login: right database, right key, and a second yes to write", async () => {
  const connect = async (options: Partial<Parameters<Connect>[0]> = {}) => {
    const deps = await connectFromEnvironment({
      database: schema,
      branch: "local",
      apply: false,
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

// --- Clearing one member's note ----------------------------------------------

const clear = async (userId = "member-1") =>
  draft([
    "--clear-note",
    await privateFile("r.json", JSON.stringify({ version: 1, userId, supportReference: "case-9" })),
  ]);
const fields = async (userId = "member-1") =>
  (await readRows("SELECT fields FROM egghead_User WHERE id = ?", [userId]))[0]?.["fields"];

void test("clearing a note takes out that one key, for that one member", async () => {
  await member(1, { fields: NOTED });
  await member(2, { fields: NOTED });
  await signIn("member-1");
  const cleared = await clear();
  assert.deepEqual(cleared.dry, { mode: "dry-run", planSha256: cleared.sha, clearNote: 1 });
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "1", ...NOTED });
  const { result, receipt } = await cleared.apply();
  assert.deepEqual(result, { mode: "apply", clearNote: "done" });
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "1" });
  assert.deepEqual(await fields("member-2"), { kept: "yes", legacyRailsUserId: "2", ...NOTED });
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
  assert.deepEqual(await fields(), { kept: "yes", legacyRailsUserId: "1" });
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
