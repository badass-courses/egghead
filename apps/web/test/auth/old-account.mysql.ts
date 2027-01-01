// An old free account that comes back at sign-in, on real MySQL: who is asked for in the
// tables, the account made in one transaction, the link used up once, and the day's limits.
// And somebody whose address is blocked because an earlier account of theirs was deleted.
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
import { rearmErasureRows } from "../../src/access/returned-payer-mysql";
import { emailLimit } from "../../src/coursebuilder/send-window";
import { assertLocalDockerDatabaseUrl } from "../../src/db/local-docker";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  suppressionKeyFingerprint,
} from "../../src/signup/legacy-identity-hmac";
import { legacyIdentityIndexWriter } from "../../src/signup/legacy-identity-index";
import {
  applyLegacyIdentityLoad,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../../src/signup/legacy-identity-load";
import { linkCodeIn } from "../../src/signup/link-code";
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
const subjects: string[] = [];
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
    "../../../../scripts/sql/returned-payer-lift.sql",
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
    EGGHEAD_BLOCKED_PEOPLE_BACK: "1",
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    expect(input).toBe("https://api.postmarkapp.com/email");
    const { Subject, TextBody } = z
      .object({ Subject: z.string(), TextBody: z.string() })
      .parse(JSON.parse(z.string().parse(init.body)));
    subjects.push(Subject);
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
  subjects.length = 0;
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
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint, exportCapturedAt) VALUES ('lii-20261230T110000Z-00000000', ?, 1, ?, UTC_TIMESTAMP(3), ?, ?, ?)",
    [
      "0".repeat(64),
      Date.now() - 60_000,
      Date.now() - 30_000,
      await legacyIdentityKeyFingerprint(key),
      Date.now() - 90_000,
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
/** Blocked long before anybody asks, as on the old site's list. */
const block = async (lifted: Date | null = null, source = "fixture") =>
  admin.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, createdAt) VALUES (?, ?, ?, '2026-11-02 03:04:05.678')",
    [await suppressionHmac(OLD, KEY), source, lifted],
  );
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
    async (_notSent, latestStartAt) => {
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
        // An ordinary sign-in link has a token, and one of ours the sealed address.
        ...(linkCodeIn(hash) ? { t: linkCodeIn(hash) ?? "" } : { a: sealedAddressIn(hash) ?? "" }),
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

const blockRow = async () =>
  (
    await rows("SELECT * FROM egghead_ErasureSuppression WHERE hmac = ?", [
      await suppressionHmac(OLD, KEY),
    ])
  )[0];
const link = (index = -1) => z.string().parse(links.at(index));
const setBlock = async (set: string, values: unknown[] = []) =>
  admin.query(`UPDATE egghead_ErasureSuppression SET ${set} WHERE hmac = ?`, [
    ...values,
    await suppressionHmac(OLD, KEY),
  ]);
const nobodyOnTheOldSite = () => admin.query("DELETE FROM egghead_LegacyIdentityIndex");
const living = () => member("living", OLD, { legacyRailsUserId: String(RAILS_ID) });

/** The sign-in form, for an address that the request found blocked. */
async function askBlocked(email = OLD) {
  const { sendBlockedAddressLink } = await import("../../src/signup/old-account");
  await afterResponse(
    (latestStartAt) => sendBlockedAddressLink({ email, next: "/lessons/intro", latestStartAt }),
    email,
  );
}
/** The pricing form, on egghead.io. */
async function startBuying() {
  const { deferSignupStart } = await import("../../src/signup/native-signup-defer");
  const { runtimeSignupStartDeps } = await import("../../src/signup/native-signup-runtime");
  await deferSignupStart(
    {
      emailNormalized: OLD,
      plan: "annual",
      origin: BASE,
      returnTo: "/lessons/intro",
    },
    () => ({ ...runtimeSignupStartDeps(), classicSells: () => false }),
  );
  await Promise.all(deferred.splice(0).map((task) => task()));
}
const PLAN = "/pricing?checkout=individual&plan=annual&resume=1&returnTo=%2Flessons%2Fintro";
const SIGN_IN = "Log in to egghead";
const BUYING = "Sign in to egghead";

type Door = {
  readonly name: string;
  readonly open: () => Promise<unknown>;
  readonly ask: () => Promise<void>;
  readonly subject: string;
  readonly lands: string;
  /** The old account that the lift names. */
  readonly names: string | null;
};
const DOORS: readonly Door[] = [
  {
    name: "signing in, with an account here",
    open: living,
    ask: askBlocked,
    subject: SIGN_IN,
    lands: IN,
    names: String(RAILS_ID),
  },
  {
    name: "signing in, with an account on the old site",
    open: async () => {},
    ask: askBlocked,
    subject: SIGN_IN,
    lands: IN,
    names: String(RAILS_ID),
  },
  {
    name: "buying, with no account at all",
    open: nobodyOnTheOldSite,
    ask: () => startBuying(),
    subject: BUYING,
    lands: BASE + PLAN,
    names: null,
  },
  {
    name: "buying, with an account here",
    open: living,
    ask: () => startBuying(),
    subject: BUYING,
    lands: BASE + PLAN,
    names: String(RAILS_ID),
  },
  {
    name: "buying, with an account on the old site",
    open: async () => {},
    ask: () => startBuying(),
    subject: BUYING,
    lands: BASE + PLAN,
    names: String(RAILS_ID),
  },
];
async function blockedAt(door: Door, source = "rails_mailkick") {
  await block(null, source);
  await door.open();
}
/** Everything that a click could have changed. */
const state = async () => ({
  users: await rows("SELECT * FROM egghead_User"),
  organizations: await rows("SELECT id FROM egghead_Organization"),
  sessions: await sessions(),
  block: await blockRow(),
});
/** Another connection, as the deletion pass has its own. */
async function deletion<T>(work: (own: mysql.Connection) => Promise<T>) {
  const own = await mysql.createConnection({
    uri: z.string().parse(process.env["DATABASE_URL"]),
    timezone: "Z",
  });
  try {
    await own.beginTransaction();
    return await work(own);
  } finally {
    await own.end();
  }
}
/** As an operator ends a lift, before the person is deleted again (pnpm erasure:rearm). */
async function endLift() {
  const own = await mysql.createConnection({
    uri: z.string().parse(process.env["DATABASE_URL"]),
    dateStrings: true,
    timezone: "Z",
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await own.beginTransaction();
    const counts = await rearmErasureRows(own, {
      hmacs: [await suppressionHmac(OLD, KEY)],
      evidenceSha256: "e".repeat(64),
      approvalSha256: "a".repeat(64),
      at: new Date().toISOString(),
      source: "confirmed_erasure",
      authority: "custody_erase_receipt",
    });
    expect(counts).toEqual({ rearmed: 1, alreadyArmed: 0 });
    await own.commit();
  } finally {
    await own.end();
  }
}
/** Until somebody waits for a lock that the pass holds. */
async function waiting(left = 200): Promise<void> {
  const [found] = await rows("SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits");
  if (Number(found?.["n"]) > 0) return;
  if (left === 0) throw new Error("Nobody waits");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return waiting(left - 1);
}
const back = (outcome: string) => [`{"event":"auth.blocked_address","outcome":"${outcome}"}`];

describe.each(DOORS)("somebody with a blocked address, $name", (door) => {
  it("gets the ordinary email, and the button lets them in once", async () => {
    await blockedAt(door);
    const before = await state();
    await door.ask();
    expect(subjects).toEqual([door.subject]);
    // The request alone changes nothing, however long nobody presses the button.
    expect(await state()).toEqual(before);
    expect(await rows("SELECT identityHmac FROM egghead_NativeSignupIntent")).toEqual([]);
    expect(inspect([links, await rows("SELECT * FROM egghead_VerificationToken")])).not.toMatch(
      /came-back|%40|@example/,
    );

    expect(await press()).toBe(door.lands);
    const [user, ...others] = await users();
    expect(others).toEqual([]);
    expect(user).toMatchObject({ email: OLD, old: door.names });
    expect(await sessions()).toEqual([{ userId: user?.["id"] }]);
    const row = await blockRow();
    expect(row).toMatchObject({
      source: "rails_mailkick",
      createdAt: new Date("2026-11-02T03:04:05.678Z"),
      liftedSource: "self sign-in",
      railsReturnedUserId: door.names,
      reErasedAt: null,
    });
    expect(row?.["liftedAt"]).toBeInstanceOf(Date);
    expect(row?.["railsReturnedAt"]).toEqual(door.names ? row?.["liftedAt"] : null);
    expect(await linkRows()).toEqual([]);
    expect(logs.filter((line) => String(line[0]).includes("blocked_address"))).toEqual([
      back("sent"),
      back("came_back"),
    ]);

    const after = await state();
    expect(await press()).toBe(REFUSED);
    expect(await state()).toEqual(after);
  });

  it("who asked never to be contacted gets no email, and no link of theirs works", async () => {
    await blockedAt(door, "support_do_not_contact");
    const before = await state();
    await door.ask();
    expect([links, await linkRows()]).toEqual([[], []]);
    expect(await state()).toEqual(before);
    // Said so after the email went.
    await setBlock("source = 'rails_mailkick'");
    await door.ask();
    await setBlock("source = 'support_do_not_contact'");
    expect(await press()).toBe(REFUSED);
    expect(await state()).toEqual(before);
  });

  it("asking twice and pressing five times at once is one account and one lift", async () => {
    await blockedAt(door);
    await Promise.all([door.ask(), door.ask()]);
    expect(links).toHaveLength(2);
    const answers = await Promise.all([
      press(link(0)),
      press(link(1)),
      press(link(0)),
      press(link(1)),
      press(link(0)),
    ]);
    // Each link signs in once, whichever press got there first.
    expect(answers.filter((answer) => answer === door.lands)).toHaveLength(2);
    expect(answers.filter((answer) => answer === REFUSED)).toHaveLength(3);
    const [user, ...others] = await users();
    expect(others).toEqual([]);
    expect(await sessions()).toEqual([{ userId: user?.["id"] }, { userId: user?.["id"] }]);
    expect(await rows("SELECT id FROM egghead_Organization")).toHaveLength(
      user?.["id"] === "living" ? 0 : 1,
    );
    expect(logs.filter((line) => String(line[0]).includes("came_back"))).toHaveLength(1);
    expect(inspect(logs)).not.toContain("alert=");
  });

  it("a link from before a second deletion does nothing, also when its row was left", async () => {
    await blockedAt(door);
    await door.ask();
    await door.ask();
    // Deleted again while it is still blocked.
    await setBlock("reErasedAt = '2026-12-30 10:00:00.123'");
    const again = await state();
    expect(await press(link(0))).toBe(REFUSED);
    expect(await state()).toEqual(again);
    // Back with a link of its own, and then deleted once more, which ends that lift.
    await door.ask();
    expect(await press(link(2))).toBe(door.lands);
    await endLift();
    const last = await state();
    expect(last.block).toMatchObject({
      source: "rails_mailkick",
      liftedAt: null,
      liftedSource: null,
      railsReturnedAt: null,
      railsReturnedUserId: null,
    });
    expect(last.block?.["reErasedAt"]).toBeInstanceOf(Date);
    expect(await press(link(0))).toBe(REFUSED);
    expect(await press(link(1))).toBe(REFUSED);
    // Nor do they get a new one: the old site's list is from before this deletion.
    const sent = links.length;
    await door.ask();
    expect(links).toHaveLength(sent);
    expect(await state()).toEqual(last);
  });

  it("a deletion that runs at the same moment wins, and leaves nothing behind", async () => {
    await blockedAt(door);
    await door.ask();
    const own = await suppressionHmac(OLD, KEY);
    const pressed = await deletion(async (pass) => {
      // In the pass's order: the person, then what is under the address.
      await pass.query("SELECT id FROM egghead_User WHERE email = ? FOR UPDATE", [OLD]);
      await pass.query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [
        `old-account-link:${own}`,
      ]);
      await pass.query("DELETE FROM egghead_User WHERE email = ?", [OLD]);
      await pass.query("DELETE FROM egghead_LegacyIdentityIndex");
      const answer = press();
      await waiting();
      await pass.commit();
      return answer;
    });
    expect(pressed).toBe(REFUSED);
    expect(await state()).toMatchObject({ users: [], organizations: [], sessions: [] });
    expect(await blockRow()).toMatchObject({ liftedAt: null, liftedSource: null });
  });

  it("a failure in the middle leaves the block, and the link still works", async () => {
    await blockedAt(door);
    await door.ask();
    const before = await state();
    await admin.query(
      "CREATE TRIGGER fails_meanwhile BEFORE UPDATE ON egghead_ErasureSuppression FOR EACH ROW SIGNAL SQLSTATE '45000'",
    );
    expect(await press()).toBe(REFUSED);
    await admin.query("DROP TRIGGER fails_meanwhile");
    expect(await state()).toEqual(before);
    expect(await press()).toBe(door.lands);
    expect(inspect(logs)).not.toContain(OLD);
  });

  it("three emails a day, and none once it is switched off", async () => {
    await blockedAt(door);
    await mapInOrder([1, 2, 3, 4], () => door.ask());
    expect(links).toHaveLength(3);
    expect(logs).toContainEqual(back("limit"));
    vi.stubEnv("EGGHEAD_BLOCKED_PEOPLE_BACK", "true");
    try {
      const before = await state();
      expect(await press()).toBe(REFUSED);
      expect(await state()).toEqual(before);
    } finally {
      vi.stubEnv("EGGHEAD_BLOCKED_PEOPLE_BACK", "1");
    }
    expect(await press()).toBe(door.lands);
  });
});

/** One that somebody began to delete on the old site, and never finished. */
const halfway = (railsUserId: number, hasLiveRailsSubscription = false) => ({
  railsUserId,
  hasLiveRailsSubscription,
  canContact: false,
  ownOptOut: true,
});

describe("whose account a blocked address leads to", () => {
  const nothingSent = async (work: () => Promise<void>) => {
    const before = await state();
    await work();
    expect([links, await linkRows()]).toEqual([[], []]);
    expect(await state()).toEqual(before);
  };
  const LEFT: readonly [string, () => Promise<unknown>][] = [
    [
      "that the old site no longer has",
      async () => {
        await living();
        await nobodyOnTheOldSite();
      },
    ],
    [
      "with another number than the old site's",
      () => member("left", OLD, { legacyRailsUserId: "777" }),
    ],
    ["with no number", () => member("left", OLD)],
    [
      // The site can't sign that one in, so an email would only lead to a refusal.
      "stored in capitals",
      () => member("left", OLD.toUpperCase(), { legacyRailsUserId: String(RAILS_ID) }),
    ],
    [
      "that differs in an accent",
      () => member("left", OLD.replace("a", "\u00e1"), { legacyRailsUserId: String(RAILS_ID) }),
    ],
  ];
  it.each(LEFT)("an account here %s stays shut, whoever asks for it", async (_, account) => {
    await block(null, "rails_mailkick");
    await account();
    await nothingSent(askBlocked);
    await nothingSent(() => startBuying());
  });

  it("so does one whose old account goes after the email went", async () => {
    await block(null, "rails_mailkick");
    await living();
    await askBlocked();
    await nobodyOnTheOldSite();
    const before = await state();
    expect(await press()).toBe(REFUSED);
    expect(await state()).toEqual(before);
  });

  it("so does one with no number that is there when a buyer without any presses", async () => {
    await block(null, "rails_mailkick");
    await nobodyOnTheOldSite();
    await startBuying();
    await member("left", OLD);
    const before = await state();
    expect(await press()).toBe(REFUSED);
    expect(await state()).toEqual(before);
  });

  it("somebody with no account at all hears nothing when signing in, like any stranger", async () => {
    await block(null, "rails_mailkick");
    await nobodyOnTheOldSite();
    await nothingSent(askBlocked);
    // Nor does a sign-in link make a first account later.
    await oldAccount(OLD, RAILS_ID);
    await askBlocked();
    await nobodyOnTheOldSite();
    expect(await press()).toBe(REFUSED);
    expect(await users()).toEqual([]);
  });

  it("with two old accounts, a member gets in and the lift names neither", async () => {
    await block(null, "rails_mailkick");
    await oldAccount(OLD, 5151);
    await living();
    await askBlocked();
    expect(await press()).toBe(IN);
    expect(await blockRow()).toMatchObject({
      liftedSource: "self sign-in",
      railsReturnedAt: null,
      railsReturnedUserId: null,
    });
  });

  it("with two old accounts and none here, nobody can say which, and Support is named", async () => {
    await block(null, "rails_mailkick");
    await oldAccount(OLD, 5151);
    await nothingSent(askBlocked);
    const before = await state();
    await startBuying();
    expect(subjects).toEqual(["We couldn't open your egghead checkout"]);
    expect(new URL(link()).hash).toBe("");
    expect([await linkRows(), await state()]).toEqual([[], before]);
  });

  it("who still pays on the old site can't buy a second plan, before the button or after", async () => {
    const { resolveSignupRoute, mysqlSignupRouteReaders } =
      await import("../../src/signup/signup-route");
    const { getMembershipSqlClient } = await import("../../src/subscriptions/database");
    const { unlinkedBuyerRefusal } = await import("../../src/subscriptions/lapsed-returner");
    await block(null, "rails_mailkick");
    await admin.query("UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 1");
    // No account here: no link to one, and no checkout.
    await nothingSent(askBlocked);
    const before = await state();
    await startBuying();
    expect(subjects).toEqual(["We couldn't open your egghead checkout"]);
    expect([await linkRows(), await state()]).toEqual([[], before]);
    // An account here: they get in, and the shop still knows about the old plan.
    await living();
    await startBuying();
    expect(await press()).toBe(BASE + PLAN);
    const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
    expect(await resolveSignupRoute({ emailNormalized: OLD, now: Date.now() }, readers)).toEqual({
      kind: "rails",
      reason: "live_rails_subscription",
    });
    expect(await unlinkedBuyerRefusal(OLD, readers, Date.now())).toBe("live_rails_subscription");
  });

  const TAKEN = "UPDATE egghead_LegacyIdentityIndexRun SET exportCapturedAt = ?";
  const since = async (set: string, at: number) => {
    await setBlock(set, [new Date(at)]);
    // The load has to be taken more than five minutes after the block.
    return at + 5 * 60_000;
  };
  const BLOCKS: readonly [string, string][] = [
    ["the first deletion", "createdAt = ?"],
    ["a later one", "reErasedAt = ?"],
  ];
  describe.each([
    ["an account here", living],
    ["only an account on the old site", async () => {}],
  ])("the old site's list can be from before the block, for %s", (_, account) => {
    it.each(BLOCKS)("%s: then it names the deleted account", async (_name, set) => {
      await block(null, "rails_mailkick");
      await account();
      const enough = await since(set, Date.now() - 20 * 60_000);
      await admin.query(TAKEN, [enough]);
      await nothingSent(askBlocked);
      await nothingSent(() => startBuying());
      // Nobody wrote down when it was taken.
      await admin.query(TAKEN, [null]);
      await nothingSent(askBlocked);
      await nothingSent(() => startBuying());

      await admin.query(TAKEN, [enough + 1]);
      await askBlocked();
      await startBuying();
      expect(links).toHaveLength(2);
      // The button asks again, whatever the list was when the email went.
      await admin.query(TAKEN, [enough]);
      const before = await state();
      expect(await press(link(0))).toBe(REFUSED);
      expect(await press(link(1))).toBe(REFUSED);
      expect(await state()).toEqual(before);
      await admin.query(TAKEN, [enough + 1]);
      expect(await press(link(0))).toBe(IN);
    });
  });

  it("a first account needs no list from after the block", async () => {
    await block(null, "rails_mailkick");
    await setBlock("createdAt = UTC_TIMESTAMP(3)");
    await nobodyOnTheOldSite();
    await startBuying();
    expect(await press()).toBe(BASE + PLAN);
    expect(await blockRow()).toMatchObject({ railsReturnedUserId: null });
  });

  /** The daily load of the old site's list, with these accounts at the address. */
  async function dailyLoad(accounts: readonly object[], startedAt: number) {
    await admin.query(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ?, lastErasureAppliedAt = 1, lastErasureRunSha256 = ? WHERE id = 1",
      [await suppressionKeyFingerprint(KEY), "0".repeat(64)],
    );
    const text = accounts.map((account) => JSON.stringify({ email: OLD, ...account })).join("\n");
    const plan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(text),
      await legacyIdentityKey(process.env),
      KEY,
    );
    const { upserted, erasedWithheld } = await applyLegacyIdentityLoad(
      legacyIdentityIndexWriter(admin),
      plan,
      {
        inputSha256: createHash("sha256").update(text).digest("hex"),
        startedAt,
        batchSize: 100,
        exportCapturedAt: startedAt,
      },
    );
    return { upserted, erasedWithheld };
  }
  it.each([
    ["an old account", [halfway(RAILS_ID)], { kind: "existing_cb_account" }],
    [
      "an old account with a running plan",
      [halfway(RAILS_ID, true)],
      { kind: "rails", reason: "live_rails_subscription" },
    ],
    [
      "two old accounts",
      [halfway(RAILS_ID), halfway(5151)],
      { kind: "rails", reason: "ambiguous_index" },
    ],
  ])("a first account stays on its own when a later load lists %s there", async (_, old, route) => {
    const { resolveSignupRoute, mysqlSignupRouteReaders } =
      await import("../../src/signup/signup-route");
    const { getMembershipSqlClient } = await import("../../src/subscriptions/database");
    await block(null, "rails_mailkick");
    await nobodyOnTheOldSite();
    // The load keeps such a row out while the address is blocked, so the button can't see it.
    expect(await dailyLoad(old, Date.now() - 5000)).toEqual({
      upserted: 0,
      erasedWithheld: old.length,
    });
    await startBuying();
    expect(await press()).toBe(BASE + PLAN);
    const [first, ...others] = await users();
    expect(others).toEqual([]);
    expect(first).toMatchObject({ email: OLD, old: null });
    const before = await state();
    const mailed = links.length;

    expect(await dailyLoad(old, Date.now())).toEqual({ upserted: old.length, erasedWithheld: 0 });
    // Nobody is mailed, the address isn't blocked again, and the account is as it was.
    expect(links).toHaveLength(mailed);
    expect(await state()).toEqual(before);
    const readers = mysqlSignupRouteReaders(getMembershipSqlClient());
    expect(await resolveSignupRoute({ emailNormalized: OLD, now: Date.now() }, readers)).toEqual(
      route,
    );
    // Whichever way they come in afterwards, it stays an account without an old number.
    await ask();
    await askBlocked();
    expect(links).toHaveLength(mailed);
    await startBuying();
    expect(subjects.slice(mailed)).toEqual([BUYING]);
    await admin.query("DELETE FROM egghead_Session");
    expect(await press()).toBe(BASE + PLAN);
    expect(await state()).toEqual({
      ...before,
      users: [expect.objectContaining({ id: first?.["id"], legacyRailsUserId: null })],
      sessions: [{ userId: first?.["id"] }],
    });
  });

  it("with the list closed for good, whoever is deleted after that stays out", async () => {
    // Imported before: the setting is read with every request.
    const { LEGACY_INDEX_SEAL_ENV } = await import("../../src/signup/signup-route");
    vi.stubEnv(LEGACY_INDEX_SEAL_ENV, "lii-20261230T110000Z-00000000");
    try {
      await block(null, "rails_mailkick");
      await living();
      // A later load doesn't move the day of the one that counts.
      await admin.query(
        "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint, exportCapturedAt) SELECT 'lii-20261230T120000Z-00000000', inputSha256, 1, startedAt, startedDbAt, completedAt, keyFingerprint, exportCapturedAt + 3600000 FROM egghead_LegacyIdentityIndexRun",
      );
      await setBlock("reErasedAt = UTC_TIMESTAMP(3)");
      await nothingSent(askBlocked);
      await nothingSent(() => startBuying());
      await setBlock("reErasedAt = NULL");
      await askBlocked();
      expect(await press()).toBe(IN);
    } finally {
      vi.stubEnv(LEGACY_INDEX_SEAL_ENV, undefined);
    }
  });

  it("without a usable list of old accounts nobody is let in", async () => {
    await block(null, "rails_mailkick");
    await living();
    await askBlocked();
    await admin.query("UPDATE egghead_LegacyIdentityIndexRun SET completedAt = NULL");
    links.length = 0;
    const before = await state();
    await askBlocked();
    await startBuying();
    expect(links).toEqual([]);
    expect(await state()).toEqual(before);
  });

  it("who paid and waits for Support gets no link, and an earlier one makes no account", async () => {
    await block(null, "rails_mailkick");
    await askBlocked();
    await admin.query(
      "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, attempt, sessionId, expiresAt) VALUES (?, 'intent', 'parked', 1, 'cs_test_synthetic', '2099-01-01')",
      [await suppressionHmac(OLD, KEY)],
    );
    const before = await state();
    expect(await press()).toBe(REFUSED);
    links.length = 0;
    await askBlocked();
    await startBuying();
    expect(links).toEqual([]);
    expect(await state()).toEqual(before);
  });

  it("an ordinary old account's link lifts nothing", async () => {
    await ask();
    await block(null, "rails_mailkick");
    const before = await state();
    expect(await press()).toBe(REFUSED);
    expect(await state()).toEqual(before);
  });

  it("the older way to lift a block passes over who asked never to be contacted, too", async () => {
    const { createMysqlSelfServiceStore } = await import("../../src/db/erasure-self-service");
    const { getEggheadDatabase } = await import("../../src/db/adapter");
    const store = createMysqlSelfServiceStore(getEggheadDatabase());
    const lift = async () => store.lift({ hmac: await suppressionHmac(OLD, KEY), at: new Date() });
    await block(null, "support_do_not_contact");
    expect(await lift()).toBe(false);
    expect(await blockRow()).toMatchObject({ liftedAt: null });
    await setBlock("source = 'rails_mailkick'");
    expect(await lift()).toBe(true);
  });

  it("the button is no yes to marketing email, and an old no comes along", async () => {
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
      await block(null, "rails_mailkick");
      await askBlocked();
      expect(await press()).toBe(IN);
      const [user] = await users();
      expect(
        await rows(
          "SELECT kind, identifier, originalId, endedAt FROM egghead_MarketingOptOut WHERE kind <> 'marker' AND id <> 'said-no'",
        ),
      ).toContainEqual({
        kind: "user",
        identifier: user?.["id"],
        originalId: "said-no",
        endedAt: null,
      });
      expect(
        await rows("SELECT endedAt FROM egghead_MarketingOptOut WHERE id = 'said-no'"),
      ).toEqual([{ endedAt: null }]);
    } finally {
      vi.stubEnv("EGGHEAD_MARKETING_OPT_OUT", undefined);
      vi.stubEnv("EGGHEAD_MARKETING_HMAC_KEY", undefined);
      await admin.query("DROP TABLE egghead_MarketingOptOut");
    }
  });
});
