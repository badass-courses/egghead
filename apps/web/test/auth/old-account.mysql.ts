// An old free account that comes back at sign-in, on real MySQL: who is asked for in the
// tables, the account made in one transaction, the link used up once, and the day's limits.
// Run with pnpm auth:canary:mysql. It makes a database of its own on that loopback server,
// with the live schema and the auth login's real rights, and drops both.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { inspect } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { emailLimit } from "../../src/coursebuilder/send-window";
import { assertLocalDockerDatabaseUrl } from "../../src/db/local-docker";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
} from "../../src/signup/legacy-identity-hmac";
import { sealedAddressIn } from "../../src/signup/sealed-address";
import { identityTokenIdentifiers } from "../../src/signup/native-signup-identifiers";
import { markerRow } from "../../src/marketing/marker";

const DATABASE = "old_account_back_test";
const LOGIN = "old_account_auth";
const BASE = "https://old-account.example.test";
const OLD = "came-back@example.test";
const RAILS_ID = 4242;
const KEY = "a".repeat(64);
let admin: mysql.Connection;
const links: string[] = [];
const logs: unknown[][] = [];
const deferred = vi.hoisted(() => new Array<() => Promise<void>>());
vi.mock("next/server", async (original) => ({
  ...(await original<object>()),
  after: (task: () => Promise<void>) => void deferred.push(task),
}));

beforeAll(async () => {
  const url = new URL(z.string().parse(process.env["LOGIN_CANARY_MYSQL_URL"]));
  assert.equal(assertLocalDockerDatabaseUrl(url.href).runtime, "local");
  url.pathname = "/";
  admin = await mysql.createConnection({ uri: url.href, multipleStatements: true, timezone: "Z" });
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}; DROP USER IF EXISTS '${LOGIN}'@'%'`);
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  await admin.changeUser({ database: DATABASE });
  const files = [
    "../../../builder-egghead/test/fixtures/live-schema.sql",
    "../../src/signup/migrations/0001-legacy-identity-index.sql",
    "../../src/signup/migrations/0002-native-signup-intent.sql",
    "../../src/signup/migrations/0004-member-email-change.sql",
  ];
  await mapInOrder(files, async (file) => {
    await admin.query(await readFile(new URL(file, import.meta.url), "utf8"));
  });
  // What the live auth login may do: it can't make a user.
  await admin.query(`CREATE USER '${LOGIN}'@'%' IDENTIFIED BY ''`);
  await mapInOrder(
    [
      "SELECT, UPDATE (id, emailVerified, fields, name) ON egghead_User",
      "SELECT, INSERT, UPDATE, DELETE ON egghead_Session",
      "SELECT, INSERT, DELETE ON egghead_VerificationToken",
      "SELECT ON egghead_ErasureSuppression",
      "SELECT, DELETE ON egghead_Account",
    ],
    (grant) => admin.query(`GRANT ${grant} TO '${LOGIN}'@'%'`),
  );
  url.pathname = `/${DATABASE}`;
  const auth = new URL(url);
  auth.username = LOGIN;
  auth.password = "";
  for (const [name, value] of Object.entries({
    EGGHEAD_RUNTIME: "local",
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    EGGHEAD_OLD_ACCOUNTS_BACK: "1",
    DATABASE_URL: url.href,
    AUTH_DATABASE_URL: auth.href,
    AUTH_SECRET: "synthetic-old-account-secret",
    AUTH_URL: BASE,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY,
    EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b".repeat(64),
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.test",
    STRIPE_SECRET_TOKEN: "sk_test_synthetic",
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    expect(input).toBe("https://api.postmarkapp.com/email");
    const { TextBody } = z
      .object({ TextBody: z.string() })
      .parse(JSON.parse(z.string().parse(init.body)));
    links.push(z.string().parse(/https:\/\/old-account\.example\.test\/\S+/.exec(TextBody)?.[0]));
    return Response.json({ MessageID: "synthetic" });
  });
  for (const method of ["error", "warn", "info", "log"] as const)
    vi.spyOn(console, method).mockImplementation((...line: unknown[]) => void logs.push(line));
}, 60_000);

afterAll(async () => {
  const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  await request(async () => {
    await getAuthMysqlPool("request").end();
  });
  await afterResponse(() => getAuthMysqlPool("deferred-token").end());
  await getEggheadMysqlPool().end();
  await admin.query(`DROP DATABASE ${DATABASE}; DROP USER '${LOGIN}'@'%'`);
  await admin.end();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  links.length = 0;
  logs.length = 0;
  await mapInOrder(
    [
      "Session",
      "VerificationToken",
      "ErasureSuppression",
      "OrganizationMembershipRole",
      "OrganizationMembership",
      "Organization",
      "User",
      "NativeSignupIntent",
      "MemberEmailChange",
      "LegacyIdentityIndex",
      "LegacyIdentityIndexRun",
    ],
    (table) => admin.query(`DELETE FROM egghead_${table}`),
  );
  const key = await legacyIdentityKey(process.env);
  await admin.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES ('lii-20261230T110000Z-00000000', ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
    [
      "0".repeat(64),
      Date.now() - 60_000,
      Date.now() - 30_000,
      await legacyIdentityKeyFingerprint(key),
    ],
  );
  await oldAccount(OLD, RAILS_ID);
});

async function oldAccount(email: string, id: number, plan = 0) {
  await admin.query(
    "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) SELECT ?, ?, ?, 1, runId, seq FROM egghead_LegacyIdentityIndexRun",
    [await legacyIdentityHmac(email, await legacyIdentityKey(process.env)), id, plan],
  );
}
const block = async (lifted: Date | null = null, source = "fixture") =>
  admin.query("INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, ?, ?)", [
    await suppressionHmac(OLD, KEY),
    source,
    lifted,
  ]);
const member = (id: string, email: string, fields: object = {}, role = "user") =>
  admin.query(
    "INSERT INTO egghead_User (id, email, role, fields, createdAt) VALUES (?, ?, ?, ?, '2026-12-01')",
    [id, email, role, JSON.stringify(fields)],
  );
async function rows(sql: string, values: unknown[] = []) {
  const [found] = await admin.query(sql, values);
  return z.array(z.record(z.string(), z.unknown())).parse(found);
}
const users = () => rows("SELECT id, email, legacyRailsUserId AS old FROM egghead_User");
const sessions = () => rows("SELECT userId FROM egghead_Session");
const linkRows = () =>
  rows(
    "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier LIKE 'old-account-link:%'",
  );

async function request<T>(work: () => Promise<T>) {
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  return withLoginOnlyRequestPhase(work);
}
/** What a request without an account does after its response. */
async function afterResponse(noAccount: (latestStartAt: number) => Promise<void>, email = OLD) {
  const work = await import("../../src/coursebuilder/login-only-deferred-work");
  const failures: unknown[] = [];
  await work.withLoginOnlyDeferredWork(
    async () => work.deferLoginOnlyNotSent("no_account", email),
    async (_email, latestStartAt) => {
      try {
        await noAccount(latestStartAt);
      } catch (error) {
        // The task itself swallows errors, so a failed check in here would go unseen.
        failures.push(error);
      }
    },
  );
  await Promise.all(deferred.splice(0).map((task) => task()));
  expect(failures).toEqual([]);
}
async function ask(email = OLD) {
  const { sendOldAccountLink } = await import("../../src/signup/old-account");
  await afterResponse(
    (latestStartAt) => sendOldAccountLink({ email, next: "/lessons/intro", latestStartAt }),
    email,
  );
}
/** The emailed link's button, as the browser presses it. */
async function press(link = links.at(-1)) {
  const { NextRequest } = await import("next/server");
  const { handleSignInLinkPost } = await import("../../src/signup/signin-link-click");
  const { searchParams, hash } = new URL(z.string().parse(link));
  const answer = await handleSignInLinkPost(
    new NextRequest(`${BASE}/signin/link/continue?again=1`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        a: sealedAddressIn(hash) ?? "",
        next: searchParams.get("next") ?? "",
      }),
    }),
  );
  return answer.headers.get("location");
}
const name = (index: number) => `limit-${index}@example.test`;
const IN = `${BASE}/lessons/intro`;
const REFUSED = `${BASE}/login?error=Verification`;
const came = (outcome: string) => [`{"event":"auth.old_account","outcome":"${outcome}"}`];

describe("an old free account that comes back", () => {
  it("is made by the button, once, with its old number and its own organization", async () => {
    await ask();
    expect(links).toHaveLength(1);
    // Nothing but the row behind the link and its two markers, and none names the address.
    expect(await users()).toEqual([]);
    const own = await suppressionHmac(OLD, KEY);
    const stored = await rows("SELECT identifier, token FROM egghead_VerificationToken");
    expect(stored).toHaveLength(3);
    expect(inspect([stored, links])).not.toMatch(/came-back|%40|@example/);
    const [row] = await linkRows();
    expect(row?.["identifier"]).toBe(`old-account-link:${own}`);
    const sealed = sealedAddressIn(new URL(z.string().parse(links[0])).hash) ?? "";
    expect(row?.["token"]).toBe(createHash("sha256").update(sealed).digest("hex"));
    // The deletion pass looks under exactly these names.
    expect(identityTokenIdentifiers(own)).toEqual(
      expect.arrayContaining([`old-account-link:${own}`, `old-account-send:${own}`]),
    );

    expect(await press()).toBe(IN);
    const [user, ...others] = await users();
    expect(others).toEqual([]);
    expect(user).toMatchObject({ email: OLD, old: String(RAILS_ID) });
    expect(await sessions()).toEqual([{ userId: user?.["id"] }]);
    expect(
      await rows(
        "SELECT o.name AS name FROM egghead_OrganizationMembership AS m INNER JOIN egghead_Organization AS o ON o.id = m.organizationId WHERE m.userId = ?",
        [user?.["id"]],
      ),
    ).toEqual([{ name: `egghead-personal:${String(user?.["id"])}` }]);
    expect(await linkRows()).toEqual([]);
    expect(await press()).toBe(REFUSED);
    expect([(await users()).length, (await sessions()).length]).toEqual([1, 1]);
    expect(logs).toEqual([
      ['{"event":"auth.signin_email_not_sent","reason":"no_account"}'],
      came("sent"),
      came("came_back"),
    ]);
  });

  const REASONS: readonly [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["is blocked", () => block(), () => admin.query("DELETE FROM egghead_ErasureSuppression")],
    [
      "was blocked, and has no account here",
      () => block(new Date("2026-12-20")),
      () => admin.query("DELETE FROM egghead_ErasureSuppression"),
    ],
    [
      "asked Support never to be contacted",
      () => block(null, "support_do_not_contact"),
      () => admin.query("DELETE FROM egghead_ErasureSuppression"),
    ],
    [
      "is one we moved a member away from",
      async () =>
        admin.query(
          "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES ('change', 'moved', ?, ?, 'done')",
          [await suppressionHmac(OLD, KEY), "c".repeat(64)],
        ),
      () => admin.query("DELETE FROM egghead_MemberEmailChange"),
    ],
    [
      "had an account that belongs to somebody here",
      () => member("other", "other@example.test", { legacyRailsUserId: String(RAILS_ID) }),
      () => admin.query("DELETE FROM egghead_User"),
    ],
    [
      "differs from an account's only in capitals",
      () => member("capitals", OLD.toUpperCase()),
      () => admin.query("DELETE FROM egghead_User"),
    ],
    [
      "differs from an account's only in an accent",
      () => member("accent", OLD.replace("a", "\u00e1")),
      () => admin.query("DELETE FROM egghead_User"),
    ],
    [
      "still has a plan on the old site",
      () => admin.query("UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 1"),
      () => admin.query("UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 0"),
    ],
    [
      "names two people",
      () => oldAccount(OLD, 5151),
      () => admin.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 5151"),
    ],
    [
      "is asked for in a table that is too old",
      () =>
        admin.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt - ?", [
          73 * 60 * 60 * 1000,
        ]),
      () =>
        admin.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = completedAt + ?", [
          73 * 60 * 60 * 1000,
        ]),
    ],
    [
      "has a payment that is still being finished",
      async () =>
        admin.query(
          "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, attempt, sessionId, expiresAt) VALUES (?, 'intent', 'parked', 1, 'cs_test_synthetic', '2099-01-01')",
          [await suppressionHmac(OLD, KEY)],
        ),
      () => admin.query("DELETE FROM egghead_NativeSignupIntent"),
    ],
  ];
  it.each(REASONS)(
    "an address that %s gets no email, and its link does nothing until that is over",
    async (_, start, over) => {
      await ask();
      const [link] = links;
      await start();
      const before = await users();
      await ask();
      expect(links).toHaveLength(1);
      expect(await press(link)).toBe(REFUSED);
      expect([await users(), await sessions()]).toEqual([before, []]);
      expect(await linkRows()).toHaveLength(1);
      await over();
      expect(await press(link)).toBe(IN);
      expect(await users()).toHaveLength(1);
    },
  );

  it("a link whose row is gone or over makes no account", async () => {
    await ask();
    await admin.query("UPDATE egghead_VerificationToken SET expires = '2026-12-01'");
    expect(await press()).toBe(REFUSED);
    await admin.query("DELETE FROM egghead_VerificationToken");
    expect(await press()).toBe(REFUSED);
    expect([await users(), await sessions()]).toEqual([[], []]);
  });

  it("somebody who never had an account gets no email", async () => {
    await ask("nobody@example.test");
    expect(links).toEqual([]);
    expect(await rows("SELECT identifier FROM egghead_VerificationToken")).toEqual([]);
    expect(logs).toEqual([['{"event":"auth.signin_email_not_sent","reason":"no_account"}']]);
  });

  it("pressed twice at once, there is one account and one sign-in", async () => {
    await mapInOrder([1, 2, 3, 4, 5], async (round) => {
      const email = `round-${round}@example.test`;
      await oldAccount(email, 9000 + round);
      await ask(email);
      const answers = await Promise.all([press(), press(), press()]);
      expect(answers.filter((answer) => answer === IN)).toHaveLength(1);
      expect(answers.filter((answer) => answer === REFUSED)).toHaveLength(2);
      expect((await users()).filter((user) => user["email"] === email)).toHaveLength(1);
      expect(await sessions()).toHaveLength(round);
      // Counted once, whichever of them signs in.
      expect(logs.filter((line) => String(line[0]).includes("came_back"))).toHaveLength(round);
      // The slower ones are refused in the ordinary way, without an alarm.
      expect(inspect(logs)).not.toContain("alert=");
      expect(await linkRows()).toEqual([]);
    });
  });

  it("a second email doesn't end the first link, and the one left over signs the same person in", async () => {
    await ask();
    await ask();
    expect(await linkRows()).toHaveLength(2);
    expect(await press(links[0])).toBe(IN);
    expect(await press(links[1])).toBe(IN);
    expect([(await users()).length, (await sessions()).length]).toEqual([1, 2]);
    expect(logs.filter((line) => String(line[0]).includes("came_back"))).toHaveLength(1);
  });

  it("a failure or a block in the middle leaves nothing behind, and the link still works", async () => {
    await ask();
    await admin.query("RENAME TABLE egghead_OrganizationMembership TO away");
    expect(await press()).toBe(REFUSED);
    await admin.query("RENAME TABLE away TO egghead_OrganizationMembership");
    expect(logs.at(-1)).toEqual(["[signup] Sign-in link failed alert=signin-link-failed"]);
    const nothing = async () => {
      expect([await users(), await rows("SELECT id FROM egghead_Organization")]).toEqual([[], []]);
      expect(await linkRows()).toHaveLength(1);
    };
    await nothing();
    // Blocked after the address was looked up, just as the account is written.
    await admin.query(
      `CREATE TRIGGER blocked_meanwhile AFTER INSERT ON egghead_User FOR EACH ROW INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES ('${await suppressionHmac(OLD, KEY)}', 'fixture')`,
    );
    expect(await press()).toBe(REFUSED);
    await admin.query("DROP TRIGGER blocked_meanwhile");
    await nothing();
    expect(await press()).toBe(IN);
    expect(inspect(logs)).not.toContain(OLD);
  });

  it("an account made here since the email is used, unless it is banned", async () => {
    await ask();
    await member("made-since", OLD, {}, "banned");
    expect(await press()).toBe(REFUSED);
    expect([await sessions(), (await linkRows()).length]).toEqual([[], 1]);
    await admin.query("UPDATE egghead_User SET role = 'user'");
    expect(await press()).toBe(IN);
    expect(await users()).toEqual([{ id: "made-since", email: OLD, old: null }]);
    expect(await sessions()).toEqual([{ userId: "made-since" }]);
    expect(logs).not.toContainEqual(came("came_back"));
  });

  it("an old no to marketing email comes along, and coming back is no yes to it", async () => {
    const key = "synthetic-marketing";
    vi.stubEnv("EGGHEAD_MARKETING_OPT_OUT", "true");
    vi.stubEnv("EGGHEAD_MARKETING_HMAC_KEY", key);
    const table = new URL(
      "../../src/marketing/migrations/0001-marketing-opt-out.sql",
      import.meta.url,
    );
    await admin.query(await readFile(table, "utf8"));
    try {
      await admin.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(key)]);
      await admin.query(
        "INSERT INTO egghead_MarketingOptOut (id, eventKey, kind, identifier, source, refusedAt) VALUES ('said-no', 'event', 'address', ?, 'test', UTC_TIMESTAMP(3))",
        [await suppressionHmac(OLD, key)],
      );
      const other = "never-said-no@example.test";
      await oldAccount(other, 5151);
      await ask();
      await ask(other);
      expect([await press(links[0]), await press(links[1])]).toEqual([IN, IN]);
      const id = (await users()).find((user) => user["email"] === OLD)?.["id"];
      expect(
        await rows(
          "SELECT identifier, originalId, endedAt FROM egghead_MarketingOptOut WHERE kind = 'user'",
        ),
      ).toEqual([{ identifier: id, originalId: "said-no", endedAt: null }]);
      // Their address still says no, too.
      expect(
        await rows(
          "SELECT id FROM egghead_MarketingOptOut WHERE kind = 'address' AND endedAt IS NULL",
        ),
      ).toEqual([{ id: "said-no" }]);
    } finally {
      vi.stubEnv("EGGHEAD_MARKETING_OPT_OUT", undefined);
      vi.stubEnv("EGGHEAD_MARKETING_HMAC_KEY", undefined);
      await admin.query("DROP TABLE egghead_MarketingOptOut");
    }
  });

  it("three a day for an address and sixty for the site, also when they come at once", async () => {
    const { getAuthMysqlPool } = await import("../../src/db/auth-database");
    const start = new Date();
    const later = (hours: number) => new Date(start.getTime() + hours * 60 * 60 * 1000);
    await afterResponse(async () => {
      const ask1 = (email: string, now: Date) =>
        emailLimit(getAuthMysqlPool("deferred-token")).oldAccount(email, now);
      const same = await Promise.all(
        ["", "+a", "+b", "+c", "+d"].map((tag) => ask1(`limit-0${tag}@example.test`, start)),
      );
      expect(same.toSorted()).toEqual(["limit", "limit", "reserved", "reserved", "reserved"]);
      // Fifty-seven are left for the site: twenty at the same moment, three times.
      const answers = await mapInOrder([0, 1, 2], (round) =>
        Promise.all(
          Array.from({ length: 20 }, (_, index) => ask1(name(round * 20 + index + 1), start)),
        ),
      );
      expect(
        answers.map((round) => round.filter((answer) => answer === "reserved").length),
      ).toEqual([20, 20, 17]);
      const left = answers.flat().indexOf("site_limit") + 1;
      expect(left).toBeGreaterThan(40);
      // The one left out isn't counted, and goes once the day is over.
      const counted = "SELECT token FROM egghead_VerificationToken WHERE identifier = ?";
      const marker = async (index: number) =>
        rows(counted, [`old-account-send:${await suppressionHmac(name(index), KEY)}`]);
      expect([await marker(left), (await marker(1)).length]).toEqual([[], 1]);
      expect(await ask1(name(left), later(23.9))).toBe("site_limit");
      expect(await ask1(name(0), later(23.9))).toBe("limit");
      expect(await ask1(name(left), later(24.1))).toBe("reserved");
      expect(await ask1(name(0), later(24.1))).toBe("reserved");
    });
  });
});
