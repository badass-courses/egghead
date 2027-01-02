// Invitee sign-in (team seats slice 4) on real MySQL: the link row's binding,
// the seat claim that creates the account under the team's row lock, and the
// mint. Run with pnpm subscription:team-proof:mysql-test, which pushes the
// schema first, on an empty loopback *_test database.
import { markerRow } from "../src/marketing/marker";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { mapInOrder } from "../src/subscriptions/grants/in-order";
import { z } from "zod";
import { assertLocalDockerDatabaseUrl, getEggheadMysqlPool } from "../src/db/local-docker";
import {
  emailLimit,
  reserveSend,
  SendWindowError,
  type LimitedEmail,
} from "../src/coursebuilder/send-window";
import { closeEggheadDatabase } from "../src/db/adapter";
import { getAuthMysqlPool, type AuthStatements } from "../src/db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../src/db/auth-query-fingerprints";
import { ConsumedTeamInviteLink } from "../src/server/login-only-token";
import {
  identityTokenIdentifiers,
  sendWindowIdentifier,
} from "../src/signup/native-signup-identifiers";
import { deferSignupStart, sendSignupStartNow } from "../src/signup/native-signup-defer";
import { runtimeSignupStartDeps, signupIdentityHmac } from "../src/signup/native-signup-runtime";
import { planSignupStartEmail } from "../src/signup/native-signup-start";
import type { SignupRoute } from "../src/signup/signup-route";
import { getMembershipDatabase } from "../src/subscriptions/database";
import type { SubscriptionState } from "../src/subscriptions/lifecycle";
import { createSubscriptionStore } from "../src/subscriptions/store";
import { teamInviteKey } from "../src/subscriptions/team-contracts";
import { claimTeamInviteSeat } from "../src/subscriptions/team-invite-claim";
import {
  issueTeamInviteLink,
  reserveTeamInviteSend,
  teamInviteLinkIdentifier,
  type BoundTeamInvite,
} from "../src/subscriptions/team-invite-link";

// The auth pool, as the app builds it: its own pool with `timezone: "Z"`, so a
// Date parameter is written as the UTC wall clock the token readers decode.
vi.mock("../src/db/auth-database", async () => {
  const { default: mysql } = await import("mysql2/promise");
  const { mysqlConnectionOptionsFromUrl } = await import("../src/db/local-docker");
  let authPool: unknown;
  return {
    getAuthMysqlPool: () => {
      localOnly();
      authPool ??= Object.assign(
        mysql.createPool({
          ...mysqlConnectionOptionsFromUrl(z.string().parse(process.env["SUBSCRIPTION_MYSQL_URL"])),
          timezone: "Z",
        }),
        // Without the limit itself: login-only-canary.mysql.ts has the real pool. On a
        // pool that a test breaks, the work meets the broken statements too.
        {
          within<T>(this: AuthStatements, _ms: number, work: (own: AuthStatements) => Promise<T>) {
            return work(this);
          },
        },
      );
      return authPool;
    },
  };
});
// The work after the response, run by the test.
const deferred = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("next/server", async (original) => ({
  ...(await original<object>()),
  after: (task: () => Promise<void>) => void deferred.push(task),
}));
vi.mock("../src/server/beta-auth-storage", () => ({ createDeferredLoginOnlyStorage: () => ({}) }));
vi.mock("../src/subscriptions/write-policy", async (original) => ({
  ...(await original<object>()),
  assertTeamWritesAllowed: () => localOnly(),
}));

function localOnly() {
  const url = process.env["SUBSCRIPTION_MYSQL_URL"];
  assert.ok(url && url === process.env["DATABASE_URL"]);
  const target = assertLocalDockerDatabaseUrl(url);
  assert.ok(target.runtime === "local" && target.database.endsWith("_test"));
}
beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", process.env["SUBSCRIPTION_MYSQL_URL"]);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("AUTH_SECRET", "synthetic-auth-secret-for-local-mysql-only-0123456789");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "a".repeat(64));
  localOnly();
  await pool().query(
    "INSERT IGNORE INTO egghead_MerchantAccount (id, label, identifier, status) VALUES ('invite-account', 'stripe', 'invite-stripe', 1)",
  );
});
afterAll(async () => {
  await getAuthMysqlPool().end();
  await closeEggheadDatabase();
  vi.unstubAllEnvs();
});

const pool = () => getEggheadMysqlPool();
const auth = () => getAuthMysqlPool();
const RUN = `inv${Date.now().toString(36)}`;
let sequence = 0;
const rowsSchema = z.array(z.record(z.string(), z.unknown()));
async function rows(sql: string, values: unknown[] = []) {
  const [result] = await pool().query(sql, values);
  return rowsSchema.parse(result);
}
const store = () => createSubscriptionStore(getMembershipDatabase(), Date.now, async () => true);

/** A paid CourseBuilder team with `seats` seats, its owner seated. */
async function team(seats: number) {
  const n = `${RUN}-${++sequence}`;
  const ownerId = `owner-${n}`;
  const subscriptionId = `subscription-${n}`;
  const organizationId = `organization-${n}`;
  await pool().query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
    ownerId,
    `owner-${n}@example.invalid`,
  ]);
  await pool().query("INSERT INTO egghead_Organization (id, name) VALUES (?, ?)", [
    organizationId,
    `Invite team ${n}`,
  ]);
  await pool().query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES (?, ?, 'invite-account', ?)",
    [`customer-${n}`, ownerId, `cus_${n}`],
  );
  await pool().query(
    "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'invite-account', ?, ?, 'invite-product')",
    [`merchant-${n}`, `sub_${n}`, `customer-${n}`],
  );
  const now = Date.now();
  const state: SubscriptionState = {
    ownerId,
    kind: "team",
    seats,
    status: "active",
    currentPeriodEnd: Math.floor(now / 1000) + 30 * 24 * 3600,
    assignments: [{ userId: ownerId, assignedAt: now - 1000 }],
    revision: null,
    reduction: null,
  };
  await pool().query(
    "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES (?, ?, 'invite-product', ?, 'active', ?)",
    [
      subscriptionId,
      organizationId,
      `merchant-${n}`,
      JSON.stringify({ ownerId, seats, membershipKind: "team", membershipState: state }),
    ],
  );
  return { subscriptionId, ownerId, email: `invitee-${n}@example.invalid`, key: null, n };
}

async function seated(subscriptionId: string) {
  const [row] = await rows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
    subscriptionId,
  ]);
  const fields = z
    .object({
      membershipState: z.object({ assignments: z.array(z.object({ userId: z.string() })) }),
    })
    .parse(row?.["fields"]);
  return fields.membershipState.assignments.map((a) => a.userId);
}
const usersWith = async (email: string) =>
  (await rows("SELECT id, email FROM egghead_User WHERE LOWER(email) = LOWER(?)", [email])).map(
    (row) => z.string().parse(row["id"]),
  );

function deps(route: SignupRoute, suppressed = false) {
  return {
    route: async () => route,
    claim: (input: Parameters<ReturnType<typeof store>["claimInvitedSeat"]>[0]) =>
      store().claimInvitedSeat(input),
    isSuppressed: async () => suppressed,
    newUserId: () => randomUUID(),
    now: () => new Date(),
  };
}
const cbNew: SignupRoute = { kind: "cb_new" };

describe("invitee link binding", () => {
  it("opens only for the exact secret, subscription and address, once", async () => {
    const t = await team(3);
    const invite: BoundTeamInvite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
    const now = new Date();
    // Another address or another team finds no row and leaves the real one intact.
    expect(
      await ConsumedTeamInviteLink.consume(
        secret,
        { ...invite, email: "other@example.invalid" },
        now,
      ),
    ).toBeNull();
    expect(
      await ConsumedTeamInviteLink.consume(
        secret,
        { ...invite, subscriptionId: "subscription-other" },
        now,
      ),
    ).toBeNull();
    const consumed = await ConsumedTeamInviteLink.consume(secret, invite, now);
    expect(consumed?.invite).toEqual(invite);
    // A replay finds the burned row.
    expect(await ConsumedTeamInviteLink.consume(secret, invite, now)).toBeNull();
    // The stored row never names the address.
    expect(
      await rows("SELECT identifier FROM egghead_VerificationToken WHERE identifier LIKE ?", [
        `%${t.email}%`,
      ]),
    ).toEqual([]);
  });

  it("refuses an expired link and a row whose token names another team, burning both", async () => {
    const t = await team(3);
    const invite: BoundTeamInvite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const stale = await issueTeamInviteLink(auth(), {
      ...invite,
      now: new Date(Date.now() - 25 * 3600 * 1000),
    });
    expect(await ConsumedTeamInviteLink.consume(stale, invite, new Date())).toBeNull();
    const forged = "forged-secret-value";
    const identifier = teamInviteLinkIdentifier(forged, invite);
    await auth().execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      identifier,
      "subscription-other",
      new Date(Date.now() + 3600 * 1000),
    ]);
    expect(await ConsumedTeamInviteLink.consume(forged, invite, new Date())).toBeNull();
    expect(
      await rows("SELECT identifier FROM egghead_VerificationToken WHERE identifier = ?", [
        identifier,
      ]),
    ).toEqual([]);
  });
});

describe("invitee seat claim", () => {
  it("seats a new member through a missing list and retries the whole claim after a real copy deadlock", async () => {
    const key = "synthetic-marketing";
    process.env["EGGHEAD_MARKETING_OPT_OUT"] = "true";
    process.env["EGGHEAD_MARKETING_HMAC_KEY"] = key;
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const holder = await pool().getConnection();
    try {
      const missing = await team(2);
      expect((await claimTeamInviteSeat(missing, deps(cbNew))).status).toBe("assigned");
      expect(warn).toHaveBeenCalledWith("marketing_copy_failed count=1 alert=marketing-copy");
      await pool().query(
        readFileSync(
          new URL("../src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
          "utf8",
        ),
      );
      await pool().query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(key)]);
      const t = await team(2);
      const full = await team(1);
      const seed =
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,'address',?,'test',UTC_TIMESTAMP(3))";
      await pool().execute(seed, ["invited", "first", await suppressionHmac(t.email, key)]);
      await pool().execute(seed, ["full", "second", await suppressionHmac(full.email, key)]);
      expect(await claimTeamInviteSeat(full, deps(cbNew))).toEqual({ status: "full" });
      expect(await rows("SELECT id FROM egghead_MarketingOptOut WHERE kind='user'")).toEqual([]);
      await holder.beginTransaction();
      // Give the rival more writes, so MySQL rolls back the claim when the locks cross.
      await mapInOrder(
        Array.from({ length: 24 }, () => randomUUID()),
        async (id) => holder.execute(seed, [id, id, id]),
      );
      await holder.query("SELECT id FROM egghead_MarketingOptOut WHERE id='invited' FOR UPDATE");
      let attempts = 0;
      const result = claimTeamInviteSeat(t, {
        ...deps(cbNew),
        newUserId: () => {
          attempts++;
          return randomUUID();
        },
      });
      await vi.waitFor(
        async () =>
          expect(
            (await rows("SELECT 1 FROM information_schema.innodb_trx WHERE trx_state='LOCK WAIT'"))
              .length,
          ).toBeGreaterThan(0),
        { interval: 150, timeout: 5000 },
      );
      await holder.execute("SELECT id FROM egghead_Subscription WHERE id=? FOR UPDATE", [
        t.subscriptionId,
      ]);
      await holder.rollback();
      const assigned = await result;
      assert.ok("userId" in assigned);
      expect(attempts).toBe(2);
      expect(await usersWith(t.email)).toEqual([assigned.userId]);
      expect(await seated(t.subscriptionId)).toEqual([t.ownerId, assigned.userId]);
      expect(
        await rows("SELECT identifier,originalId FROM egghead_MarketingOptOut WHERE kind='user'"),
      ).toEqual([{ identifier: assigned.userId, originalId: "invited" }]);
    } finally {
      delete process.env["EGGHEAD_MARKETING_OPT_OUT"];
      delete process.env["EGGHEAD_MARKETING_HMAC_KEY"];
      await holder.rollback();
      holder.release();
      warn.mockRestore();
    }
  }, 15000);
  it("creates the invited account with its personal organization and seats it, then mints once", async () => {
    const t = await team(3);
    const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const result = await claimTeamInviteSeat(invite, deps(cbNew));
    assert.ok("userId" in result);
    expect(result.status).toBe("assigned");
    expect(await usersWith(t.email)).toEqual([result.userId]);
    expect(await seated(t.subscriptionId)).toContain(result.userId);
    expect(
      await rows("SELECT id FROM egghead_OrganizationMembership WHERE userId = ?", [result.userId]),
    ).not.toEqual([]);
    const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
    const consumed = await ConsumedTeamInviteLink.consume(secret, invite, new Date());
    assert.ok(consumed);
    const minted = await ConsumedTeamInviteLink.mint(consumed, result.userId, new Date());
    expect(minted?.email).toBe(t.email);
    await expect(
      ConsumedTeamInviteLink.mint(consumed, result.userId, new Date()),
    ).rejects.toThrow();
    // A second claim for the same address is the same account, already seated.
    expect(await claimTeamInviteSeat(invite, deps(cbNew))).toEqual({
      status: "already-assigned",
      userId: result.userId,
    });
    expect(await usersWith(t.email)).toEqual([result.userId]);
  });

  it("reuses an existing account with exactly the invited address, and signs it in", async () => {
    const t = await team(3);
    const existing = `existing-${t.n}`;
    await pool().query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [existing, t.email]);
    const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    expect(await claimTeamInviteSeat(invite, deps({ kind: "existing_cb_account" }))).toEqual({
      status: "assigned",
      userId: existing,
    });
    expect(await usersWith(t.email)).toEqual([existing]);
    const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
    const consumed = await ConsumedTeamInviteLink.consume(secret, invite, new Date());
    assert.ok(consumed);
    expect((await ConsumedTeamInviteLink.mint(consumed, existing, new Date()))?.email).toBe(
      t.email,
    );
  });

  // Login-only sign-in refuses a stored address that is not canonical, so a
  // seat for one would be taken by an account that cannot sign in.
  it("refuses an account the email column only folds onto the invited address", async () => {
    const t = await team(3);
    const existing = `existing-${t.n}`;
    await pool().query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
      existing,
      t.email.replace("invitee", "Invitee"),
    ]);
    const before = await seated(t.subscriptionId);
    expect(
      await claimTeamInviteSeat(
        { subscriptionId: t.subscriptionId, email: t.email, key: null },
        deps({ kind: "existing_cb_account" }),
      ),
    ).toEqual({ status: "refused" });
    expect(await usersWith(t.email)).toEqual([existing]);
    expect(await seated(t.subscriptionId)).toEqual(before);
  });

  it("never mints for an account whose address is not the invite's", async () => {
    const t = await team(3);
    const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
    const consumed = await ConsumedTeamInviteLink.consume(secret, invite, new Date());
    assert.ok(consumed);
    expect(await ConsumedTeamInviteLink.mint(consumed, t.ownerId, new Date())).toBeNull();
  });

  it.each([
    ["a full team", 1, cbNew, false, "full"],
    ["a suppressed address", 3, cbNew, true, "refused"],
    [
      "an account that vanished since the route read",
      3,
      { kind: "existing_cb_account" },
      false,
      "refused",
    ],
  ] as const)(
    "rolls back the account and seat for %s",
    async (_, seats, route, suppressed, status) => {
      const t = await team(seats);
      const before = await seated(t.subscriptionId);
      expect(
        await claimTeamInviteSeat(
          { subscriptionId: t.subscriptionId, email: t.email, key: null },
          deps(route, suppressed),
        ),
      ).toEqual({ status });
      expect(await usersWith(t.email)).toEqual([]);
      expect(await seated(t.subscriptionId)).toEqual(before);
    },
  );

  it("seats nobody for a Rails route or a missing team", async () => {
    const t = await team(3);
    expect(
      await claimTeamInviteSeat(
        { subscriptionId: t.subscriptionId, email: t.email, key: null },
        deps({ kind: "rails", reason: "suppressed" }),
      ),
    ).toEqual({ status: "refused" });
    expect(
      await claimTeamInviteSeat(
        { subscriptionId: "subscription-missing", email: t.email, key: null },
        deps(cbNew),
      ),
    ).toEqual({ status: "not-found" });
    expect(await usersWith(t.email)).toEqual([]);
  });
});

/** Change the team's stored lifecycle state, as a later owner or billing change would. */
async function editTeamState(subscriptionId: string, edit: Record<string, unknown>) {
  const [row] = await rows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
    subscriptionId,
  ]);
  const fields = z
    .object({ membershipState: z.record(z.string(), z.unknown()) })
    .passthrough()
    .parse(row?.["fields"]);
  await pool().query("UPDATE egghead_Subscription SET fields = ? WHERE id = ?", [
    JSON.stringify({ ...fields, membershipState: { ...fields.membershipState, ...edit } }),
    subscriptionId,
  ]);
}

describe("an invitation goes with the key its team has", () => {
  const keyOf = async (subscriptionId: string) => {
    const [row] = await rows("SELECT fields FROM egghead_Subscription WHERE id = ?", [
      subscriptionId,
    ]);
    return teamInviteKey(row?.["fields"]);
  };

  it("once the team has a new one, an earlier invitation seats nobody and leaves no account", async () => {
    const t = await team(3);
    const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
    expect(await store().renewInvites(t)).toEqual({ status: "renewed" });
    const before = await seated(t.subscriptionId);
    const consumed = await ConsumedTeamInviteLink.consume(secret, invite, new Date());
    assert.ok(consumed);
    expect(await claimTeamInviteSeat(consumed.invite, deps(cbNew))).toEqual({
      status: "not-found",
    });
    expect(await usersWith(t.email)).toEqual([]);
    expect(await seated(t.subscriptionId)).toEqual(before);

    const key = await keyOf(t.subscriptionId);
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    const current = { ...invite, key };
    const next = await issueTeamInviteLink(auth(), { ...current, now: new Date() });
    const clicked = await ConsumedTeamInviteLink.consume(next, current, new Date());
    assert.ok(clicked);
    const result = await claimTeamInviteSeat(clicked.invite, deps(cbNew));
    expect(result.status).toBe("assigned");
    // Somebody with a seat keeps it, whatever invitation they open.
    assert.ok("userId" in result);
    expect(await claimTeamInviteSeat(invite, deps(cbNew))).toEqual({
      status: "already-assigned",
      userId: result.userId,
    });
  });

  it("somebody taken off the team doesn't come back with the invitation they had", async () => {
    const t = await team(3);
    const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
    const joined = await claimTeamInviteSeat(invite, deps(cbNew));
    assert.ok("userId" in joined);
    const seat = { subscriptionId: t.subscriptionId, ownerId: t.ownerId, userId: joined.userId };
    expect(await store().removeSeat(seat)).toEqual({ status: "removed" });
    const existing = deps({ kind: "existing_cb_account" });
    expect(await claimTeamInviteSeat(invite, existing)).toEqual({ status: "not-found" });
    expect(await store().assignSeat(seat, { key: null })).toEqual({ status: "not-found" });
    expect(await seated(t.subscriptionId)).toEqual([t.ownerId]);
    // Invited again, they join again.
    const key = await keyOf(t.subscriptionId);
    expect(await claimTeamInviteSeat({ ...invite, key }, existing)).toEqual({
      status: "assigned",
      userId: joined.userId,
    });
  });
});

describe("invitee claim after the mail went out (Opus B1)", () => {
  // A seat cut below the roster pauses invites until the owner picks who stays;
  // a canceled state closes them. Both seat nobody even without this check
  // (the assignment refuses a team with no free seat or no access); the check
  // gives the right answer and creates no account to roll back.
  it.each([
    ["paused", "over capacity", { status: "paused" }],
    ["closed", "canceled", { status: "not-found" }],
  ] as const)(
    "a team %s after the link was issued seats nobody and creates no account",
    async (_, edit, answer) => {
      const t = await team(3);
      const invite = { subscriptionId: t.subscriptionId, email: t.email, key: null };
      const secret = await issueTeamInviteLink(auth(), { ...invite, now: new Date() });
      await editTeamState(
        t.subscriptionId,
        edit === "canceled"
          ? { status: "canceled" }
          : {
              seats: 1,
              assignments: [
                { userId: t.ownerId, assignedAt: Date.now() - 2000 },
                { userId: `kept-${t.n}`, assignedAt: Date.now() - 1000 },
              ],
            },
      );
      const before = await seated(t.subscriptionId);
      const consumed = await ConsumedTeamInviteLink.consume(secret, invite, new Date());
      assert.ok(consumed);
      // Refused before any account is looked up or created.
      const isSuppressed = vi.fn(async () => false);
      expect(await claimTeamInviteSeat(consumed.invite, { ...deps(cbNew), isSuppressed })).toEqual(
        answer,
      );
      expect(isSuppressed).not.toHaveBeenCalled();
      expect(await usersWith(t.email)).toEqual([]);
      expect(await seated(t.subscriptionId)).toEqual(before);
    },
  );

  it("an open team still seats the invitee (control)", async () => {
    const t = await team(3);
    await editTeamState(t.subscriptionId, { seats: 2 });
    const result = await claimTeamInviteSeat(
      { subscriptionId: t.subscriptionId, email: t.email, key: null },
      deps(cbNew),
    );
    expect(result.status).toBe("assigned");
  });
});

describe("invitee claim refuses a banned account", () => {
  it.each([
    ["role", "banned", "{}"],
    ["flag", "user", JSON.stringify({ isBanned: true })],
    ["string flag", "user", JSON.stringify({ isBanned: "true" })],
  ])("banned by %s: refused, seat unchanged", async (_, role, fields) => {
    const t = await team(3);
    const existing = `banned-${t.n}`;
    await pool().query("INSERT INTO egghead_User (id, email, role, fields) VALUES (?, ?, ?, ?)", [
      existing,
      t.email,
      role,
      fields,
    ]);
    const before = await seated(t.subscriptionId);
    expect(
      await claimTeamInviteSeat(
        { subscriptionId: t.subscriptionId, email: t.email, key: null },
        deps({ kind: "existing_cb_account" }),
      ),
    ).toEqual({ status: "refused" });
    expect(await seated(t.subscriptionId)).toEqual(before);
  });
});

/** A promise and the function that settles it. */
function gate() {
  const settle: { open?: () => void } = {};
  const promise = new Promise<void>((resolve) => {
    settle.open = resolve;
  });
  return { promise, open: () => settle.open?.() };
}

describe("invitee send window", () => {
  it("one send per address per window, one winner under concurrency, open again after", async () => {
    const email = `window-${RUN}@example.invalid`;
    const now = new Date();
    const results = await Promise.all([
      reserveTeamInviteSend(auth(), email, now),
      reserveTeamInviteSend(auth(), email, now),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await reserveTeamInviteSend(auth(), email, now)).toBe(false);
    expect(await reserveTeamInviteSend(auth(), `other-${email}`, now)).toBe(true);
    const later = new Date(now.getTime() + 5 * 60 * 1000 + 1000);
    expect(await reserveTeamInviteSend(auth(), email, later)).toBe(true);
    // A held sign-up has a window of its own, so neither mail blocks the other.
    expect(await reserveSend(auth(), "signup-held-send", email, now)).toBe(true);
    expect(await reserveSend(auth(), "signup-held-send", email, now)).toBe(false);
    // The window is five minutes, not less.
    const almost = new Date(now.getTime() + 5 * 60 * 1000 - 1000);
    expect(await reserveSend(auth(), "signup-held-send", email, almost)).toBe(false);
    expect(await reserveSend(auth(), "signup-held-send", email, later)).toBe(true);
    // The marker names no address.
    const marks = await rows(
      "SELECT identifier FROM egghead_VerificationToken WHERE identifier LIKE 'team-invite-send:%' OR identifier LIKE 'signup-held-send:%'",
    );
    expect(marks.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(marks)).not.toContain(email);
    // Erasure looks for exactly these, by the address's own hash.
    const mine = identityTokenIdentifiers(await signupIdentityHmac(email));
    const found = marks.filter(({ identifier }) => mine.some((one) => one === identifier));
    expect(found).toHaveLength(2);
    // The hash folds case, as erasure does.
    expect(await reserveSend(auth(), "signup-held-send", email.toUpperCase(), later)).toBe(false);
  });

  it("two held sign-ups at once, as production wires them: exactly one sends", async () => {
    const email = `held-${RUN}@example.invalid`;
    const { reserveSend: reserve } = runtimeSignupStartDeps();
    const now = new Date();
    const both = await Promise.all([reserve(email, now), reserve(email, now)]);
    expect(both.filter(Boolean)).toHaveLength(1);
    // It is the sign-up window, and it is still taken.
    expect(await reserveSend(auth(), "signup-held-send", email, now)).toBe(false);
    expect(await reserveTeamInviteSend(auth(), email, now)).toBe(true);
  });

  it("only a taken window means already sent: a failed save alarms, and names nobody", async () => {
    const email = `lost-${RUN}@example.invalid`;
    const base = auth();
    const real = base.execute.bind(base);
    const client = new Proxy(base, {
      get: (target, property) =>
        property === "execute"
          ? async (...args: Parameters<typeof real>) => {
              const statement: unknown = args[0];
              if (statement === AUTH_QUERY_FINGERPRINTS.createToken)
                throw Object.assign(new Error(`lost ${email}`), { code: "ECONNRESET" });
              return real(...args);
            }
          : Reflect.get(target, property),
    });
    const now = new Date();
    const lost = reserveSend(client, "signup-held-send", email, now);
    await expect(lost).rejects.toThrow(/^Send window: store failed$/);
    // An invite is refused as before, and now says so.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await reserveTeamInviteSend(client, email, now)).toBe(false);
    expect(logged.mock.calls).toEqual([
      ["[team] Invitee send limit could not be saved alert=team-invite-window-failed"],
    ]);
    logged.mockRestore();
    // Without the key no marker could be found again, so nothing may be sent.
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    await expect(reserveSend(auth(), "signup-held-send", email, now)).rejects.toThrow(
      /^Send window: store failed$/,
    );
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "a".repeat(64));
    // Nothing was saved, so the next request can send.
    expect(await reserveSend(auth(), "signup-held-send", email, now)).toBe(true);
  });

  // Opus and Astra r2 N1: renewing an expired window must have one winner.
  // B reads the expired marker, then waits while A renews the window. Before
  // the fix B's delete removed A's fresh marker and B sent as well.
  it("a request that read an expired window can't delete the fresh one another just wrote", async () => {
    const email = `renew-${RUN}@example.invalid`;
    const start = new Date();
    expect(await reserveTeamInviteSend(auth(), email, start)).toBe(true);
    const later = new Date(start.getTime() + 5 * 60 * 1000 + 1000);
    const read = gate();
    const held = gate();
    const base = auth();
    const real = base.execute.bind(base);
    let paused = false;
    const gated = new Proxy(base, {
      get(target, property) {
        if (property !== "execute") return Reflect.get(target, property);
        return async (...args: Parameters<typeof real>) => {
          const out = await real(...args);
          const [statement] = args;
          if (
            !paused &&
            typeof statement === "object" &&
            statement.sql === AUTH_QUERY_FINGERPRINTS.tokenByIdentifier
          ) {
            paused = true;
            read.open();
            await held.promise;
          }
          return out;
        };
      },
    });
    const late = reserveTeamInviteSend(gated, email, later);
    await read.promise;
    expect(await reserveTeamInviteSend(auth(), email, later)).toBe(true);
    held.open();
    expect(await late).toBe(false);
    // A's renewed window still holds.
    expect(await reserveTeamInviteSend(auth(), email, new Date(later.getTime() + 1000))).toBe(
      false,
    );
  });

  it("an expired window renews exactly once when many requests race", async () => {
    const email = `race-${RUN}@example.invalid`;
    const start = new Date();
    expect(await reserveTeamInviteSend(auth(), email, start)).toBe(true);
    const later = new Date(start.getTime() + 5 * 60 * 1000 + 1000);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => reserveTeamInviteSend(auth(), email, later)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

/** One request's question. */
const allowEmail = (
  client: Parameters<typeof emailLimit>[0],
  kind: LimitedEmail,
  email: string,
  now: Date,
) => emailLimit(client).allow(kind, email, now);
/** One request's first question, as production wires it. */
const firstRequest = (press: string, email: string, now: Date) =>
  runtimeSignupStartDeps().firstRequest(press, email, now);
/** Today's one lift of Postmark's hold. */
const lift = (email: string, now?: Date, client: Parameters<typeof emailLimit>[0] = auth()) =>
  emailLimit(client).liftHold(email, now);
/** Gives a lift back, if this request took it. */
const untake = async (taken: Awaited<ReturnType<typeof lift>>) => {
  if (typeof taken !== "function") throw new Error("No lift taken");
  await taken();
};
const causeLine = (cause: string) => [`[email] An email somebody asked for failed cause=${cause}`];
const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});
describe("checkout link, sign-in link and payment note limit", () => {
  const MINUTE = 60 * 1000;
  const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * MINUTE);
  const after = (start: Date, seconds: number) => at(start, seconds / 60);

  it("three of each kind in 15 minutes, and each slot frees up on its own", async () => {
    const email = `limit-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    // As production wires it.
    const { allowEmail: allow } = runtimeSignupStartDeps();
    expect(await allow("checkout", email, start)).toBe(true);
    expect(await allow("checkout", email.toUpperCase(), at(start, 5))).toBe(true);
    expect(await allow("checkout", email, at(start, 5))).toBe(true);
    expect(warned).not.toHaveBeenCalled();
    expect(await allow("checkout", email.toUpperCase(), at(start, 6))).toBe(false);
    expect(warned.mock.calls).toEqual([
      ['[egghead-subscriptions] warning=email-limit-reached {"kind":"checkout"}'],
    ]);
    // The other kind, the other mails and another address have their own.
    expect(await allow("signin", email, at(start, 6))).toBe(true);
    expect(await reserveSend(auth(), "signup-held-send", email, at(start, 6))).toBe(true);
    expect(await allow("payment", email, at(start, 6))).toBe(true);
    expect(await allow("checkout", `other-${email}`, at(start, 6))).toBe(true);
    // Fifteen minutes, not less, and only the first slot is that old.
    expect(await allow("checkout", email, at(start, 14.9))).toBe(false);
    expect(await allow("checkout", email, at(start, 15.1))).toBe(true);
    expect(await allow("checkout", email, at(start, 15.1))).toBe(false);
    // Erasure finds every marker by the address's own hash, and none names it.
    const mine = identityTokenIdentifiers(await signupIdentityHmac(email));
    const marks = await rows(
      "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier LIKE '%-link-send:%' OR identifier LIKE 'payment-note-send:%'",
    );
    expect(marks.filter(({ identifier }) => mine.some((one) => one === identifier))).toHaveLength(
      5,
    );
    expect(JSON.stringify(marks)).not.toContain(email);
    warned.mockRestore();
  });

  it("using up one kind leaves the other two whole", async () => {
    const email = `limit-kinds-${RUN}@example.invalid`;
    const now = new Date();
    const warned = warnings();
    const { allowEmail: allow } = runtimeSignupStartDeps();
    const kinds = (["signin", "payment", "checkout"] as const).flatMap((kind) =>
      Array.from({ length: 4 }, () => kind),
    );
    const answers = await mapInOrder(kinds, (kind) => allow(kind, email, now));
    const each = [true, true, true, false];
    expect(answers).toEqual([...each, ...each, ...each]);
    warned.mockRestore();
  });

  it("requests at the same moment share what is left: one for the last slot, three for an expired set", async () => {
    const email = `limit-race-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const together = async (count: number, now: Date) =>
      (
        await Promise.all(
          Array.from({ length: count }, () => allowEmail(auth(), "signin", email, now)),
        )
      ).filter(Boolean).length;
    expect(await together(2, start)).toBe(2);
    expect(await together(2, start)).toBe(1);
    expect(await together(8, at(start, 16))).toBe(3);
    warned.mockRestore();
  });

  it("requests at the same moment that hit a database deadlock still share three", async () => {
    const warned = warnings();
    const now = new Date();
    const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] ?? "";
    // MySQL only renews this list when nobody has read it for a tenth of a second.
    const waiting = async () =>
      Number(
        (
          await rows(
            "SELECT COUNT(*) AS n FROM information_schema.innodb_trx WHERE trx_state = 'LOCK WAIT'",
          )
        )[0]?.["n"],
      );
    const untilWaiting = (count: number) =>
      vi.waitFor(async () => expect(await waiting()).toBe(count), {
        interval: 150,
        timeout: 5_000,
      });
    // A real deadlock, every time: eight requests wait to write the first marker while
    // another transaction holds it. That one is undone, all eight may go on at once,
    // and MySQL ends all but one of them.
    const base = auth();
    const execute = base.execute.bind(base);
    let deadlocks = 0;
    const counting = new Proxy(base, {
      get: (target, property) =>
        property === "execute"
          ? (...args: Parameters<typeof execute>) =>
              execute(...args).catch((error: unknown) => {
                if (error instanceof Error && "code" in error && error.code === "ER_LOCK_DEADLOCK")
                  deadlocks++;
                throw error;
              })
          : Reflect.get(target, property),
    });
    const burst = async (round: number) => {
      const email = `limit-deadlock-${round}-${RUN}@example.invalid`;
      deadlocks = 0;
      await untilWaiting(0);
      const holder = await pool().getConnection();
      try {
        await holder.beginTransaction();
        await holder.query(
          "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, 'sent-1', ?)",
          [sendWindowIdentifier("signin-link-send", await suppressionHmac(email, key)), now],
        );
        const answers = Promise.all(
          Array.from({ length: 8 }, () => allowEmail(counting, "signin", email, now)),
        );
        await untilWaiting(8);
        await holder.rollback();
        const allowed = (await answers).filter(Boolean).length;
        // Without a deadlock this would prove nothing.
        expect(deadlocks).toBeGreaterThan(0);
        return allowed;
      } finally {
        await holder.rollback();
        holder.release();
      }
    };
    // The requests are already running while this test holds the lock, which can take
    // longer than the half second they have. The four tries still count.
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    let allowed: number[];
    try {
      allowed = await mapInOrder(
        Array.from({ length: 10 }, (_, round) => round),
        burst,
      );
    } finally {
      clock.mockRestore();
    }
    expect(allowed).toEqual(Array.from({ length: 10 }, () => 3));
    const lines = warned.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes("email-limit-unavailable"))).toEqual([]);
    warned.mockRestore();
  }, 30_000);

  it("a deadlock starts again from the read, four times at most; no other failure is tried again", async () => {
    const now = new Date();
    const base = auth();
    const real = base.execute.bind(base);
    const { tokenByIdentifier, createToken } = AUTH_QUERY_FINGERPRINTS;
    let asked: string[] = [];
    /** The first `times` tries to save a marker fail with this code. */
    const failing = (code: string, times: number) => {
      asked = [];
      let left = times;
      return new Proxy(base, {
        get: (target, property) =>
          property === "execute"
            ? async (...args: Parameters<typeof real>) => {
                const [statement] = args;
                const sql = typeof statement === "string" ? statement : statement.sql;
                asked.push(sql);
                if (sql === createToken && left-- > 0)
                  throw Object.assign(new Error("synthetic"), { code });
                return real(...args);
              }
            : Reflect.get(target, property),
      });
    };
    const warned = warnings();
    const email = `limit-retry-${RUN}@example.invalid`;
    expect(await allowEmail(failing("ER_LOCK_DEADLOCK", 3), "signin", email, now)).toBe(true);
    expect(asked).toEqual(Array.from({ length: 4 }, () => [tokenByIdentifier, createToken]).flat());
    // It was counted: two are left.
    const more = () => allowEmail(base, "signin", email, now);
    expect([await more(), await more(), await more()]).toEqual([true, true, false]);
    expect(warned.mock.calls).toEqual([
      ['[egghead-subscriptions] warning=email-limit-reached {"kind":"signin"}'],
    ]);

    // After the last try the email goes, as when the markers can't be saved at all.
    const line = '[egghead-subscriptions] warning=email-limit-unavailable {"kind":"signin"}';
    warned.mockClear();
    const other = `other-${email}`;
    expect(await allowEmail(failing("ER_LOCK_DEADLOCK", 9), "signin", other, now)).toBe(true);
    expect(asked).toHaveLength(8);
    await expect(
      reserveSend(failing("ER_LOCK_DEADLOCK", 9), "signup-held-send", other, now),
    ).rejects.toBeInstanceOf(SendWindowError);
    expect(asked).toHaveLength(8);
    // A lock that takes too long already kept someone waiting.
    expect(await allowEmail(failing("ER_LOCK_WAIT_TIMEOUT", 1), "signin", other, now)).toBe(true);
    expect(asked).toHaveLength(2);
    expect(await allowEmail(failing("ECONNRESET", 1), "signin", other, now)).toBe(true);
    expect(asked).toHaveLength(2);
    expect(warned.mock.calls).toEqual([[line], [line], [line]]);

    // Half a second after the first try no other one starts, however few there were.
    warned.mockClear();
    const late = failing("ER_LOCK_DEADLOCK", 1);
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(501);
    try {
      expect(await allowEmail(late, "signin", `late-${email}`, now)).toBe(true);
    } finally {
      clock.mockRestore();
    }
    expect(asked).toEqual([tokenByIdentifier, createToken]);
    expect(warned.mock.calls).toEqual([[line]]);
    warned.mockRestore();
  });

  it("lets the email go when the markers can't be read or saved, and names nobody", async () => {
    const email = `limit-lost-${RUN}@example.invalid`;
    const now = new Date();
    const base = auth();
    const real = base.execute.bind(base);
    const without = (broken: string) =>
      new Proxy(base, {
        get: (target, property) =>
          property === "execute"
            ? async (...args: Parameters<typeof real>) => {
                const [statement] = args;
                if ((typeof statement === "string" ? statement : statement.sql) === broken)
                  throw Object.assign(new Error(`lost ${email}`), { code: "ECONNRESET" });
                return real(...args);
              }
            : Reflect.get(target, property),
      });
    const warned = warnings();
    const { tokenByIdentifier, createToken, deleteExpiredToken } = AUTH_QUERY_FINGERPRINTS;
    expect(await allowEmail(without(tokenByIdentifier), "signin", email, now)).toBe(true);
    expect(await allowEmail(without(createToken), "checkout", email, now)).toBe(true);
    // The five-minute limit sends nothing then, and its error never names the cause.
    expect(await reserveSend(auth(), "signup-held-send", email, now)).toBe(true);
    const later = new Date(now.getTime() + 16 * MINUTE);
    await mapInOrder([tokenByIdentifier, deleteExpiredToken, createToken], async (broken) => {
      const failure: unknown = await reserveSend(
        without(broken),
        "signup-held-send",
        email,
        later,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SendWindowError);
      expect(inspect(failure)).not.toMatch(/lost|limit-lost|ECONNRESET/);
    });
    expect(warned.mock.calls).toEqual([
      ['[egghead-subscriptions] warning=email-limit-unavailable {"kind":"signin"}'],
      ['[egghead-subscriptions] warning=email-limit-unavailable {"kind":"checkout"}'],
    ]);
    // A log line that fails doesn't decide either answer.
    warned.mockImplementation(() => {
      throw new Error("log failed");
    });
    expect(await allowEmail(without(tokenByIdentifier), "payment", email, now)).toBe(true);
    const four = await mapInOrder([1, 2, 3, 4], () => allowEmail(auth(), "payment", email, now));
    expect(four).toEqual([true, true, true, false]);
    warned.mockRestore();
  });

  it("an email that didn't go gives its own slot back, once", async () => {
    const email = `limit-back-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const ask = (now: Date) => allowEmail(auth(), "signin", email, now);
    const failed = emailLimit(auth());
    expect(await failed.allow("signin", email, start)).toBe(true);
    expect([await ask(start), await ask(start), await ask(start)]).toEqual([true, true, false]);
    await failed.giveBack();
    expect([await ask(start), await ask(start)]).toEqual([true, false]);
    // Not twice: that slot belongs to the request that took it since.
    await failed.giveBack();
    expect(await ask(start)).toBe(false);
    // Nothing taken, nothing given back.
    const refused = emailLimit(auth());
    expect(await refused.allow("signin", email, start)).toBe(false);
    await refused.giveBack();
    expect(await ask(start)).toBe(false);
    warned.mockRestore();
  });

  it("a late give-back can't free a slot someone took after its marker expired", async () => {
    const email = `limit-late-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const slow = emailLimit(auth());
    expect(await slow.allow("payment", email, start)).toBe(true);
    const ask = () => allowEmail(auth(), "payment", email, at(start, 16));
    expect([await ask(), await ask(), await ask()]).toEqual([true, true, true]);
    await slow.giveBack();
    expect(await ask()).toBe(false);
    warned.mockRestore();
  });

  /** The auth pool, where `statement` fails with `code` the first `times` times, after
   * working `before` times. */
  const failing = (statement: string, code: string, times: number, before = 0) => {
    let works = before;
    const base = auth();
    const real = base.execute.bind(base);
    let left = times;
    return new Proxy(base, {
      get: (target, property) =>
        property === "execute"
          ? async (...args: Parameters<typeof real>) => {
              const [sql] = args;
              if ((typeof sql === "string" ? sql : sql.sql) === statement && left > 0) {
                if (works === 0) {
                  left -= 1;
                  throw Object.assign(new Error("synthetic"), { code });
                }
                works -= 1;
              }
              return real(...args);
            }
          : Reflect.get(target, property),
    });
  };

  it("one press of the button goes on once, however often the browser sends it", async () => {
    const email = `press-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const name = `press-${RUN}`;
    const together = Array.from({ length: 3 }, () => emailLimit(auth()));
    const answers = await Promise.all(together.map((one) => one.first(name, email, start)));
    expect(answers.filter(Boolean)).toHaveLength(1);
    // Still at work, then sent: the browser's next one, ten seconds later, adds nothing.
    expect(await firstRequest(name, email, after(start, 7.9))).toBe(false);
    await together[answers.indexOf(true)]?.sent(after(start, 2));
    expect(await firstRequest(name, email, after(start, 10))).toBe(false);
    expect(await firstRequest(name, email, after(start, 20))).toBe(false);
    expect(await firstRequest(name, email, after(start, 121.9))).toBe(false);
    expect(await firstRequest(name, email, after(start, 123.1))).toBe(true);
    // Another press, and another address with this name, have nothing to do with it.
    expect(await firstRequest(`other-${name}`, email, start)).toBe(true);
    expect(await firstRequest(name, `other-${email}`, start)).toBe(true);
    // It takes none of the three emails.
    const ask = () => allowEmail(auth(), "checkout", email, start);
    expect([await ask(), await ask(), await ask(), await ask()]).toEqual([true, true, true, false]);
    // Erasure finds it by the address's own hash, and it names neither.
    const mine = identityTokenIdentifiers(await signupIdentityHmac(email));
    const marks = await rows(
      "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier LIKE 'signup-form-send:%'",
    );
    expect(marks.filter(({ identifier }) => mine.some((one) => one === identifier))).toHaveLength(
      3,
    );
    expect(JSON.stringify(marks)).not.toContain(RUN);
    warned.mockRestore();
  });

  it("the browser's next request sends the email when the first one's server died before it", async () => {
    const email = `press-died-${RUN}@example.invalid`;
    const start = new Date();
    const name = `press-died-${RUN}`;
    expect(await firstRequest(name, email, start)).toBe(true);
    // Two at once, ten seconds later: one of them sends it, and after that none does.
    const next = Array.from({ length: 2 }, () => emailLimit(auth()));
    const answers = await Promise.all(next.map((one) => one.first(name, email, after(start, 10))));
    expect(answers.filter(Boolean)).toHaveLength(1);
    await next[answers.indexOf(true)]?.sent(after(start, 11));
    expect(await firstRequest(name, email, after(start, 20))).toBe(false);
  });

  it("a press is free again within seconds when its email went but that can't be saved", async () => {
    const email = `press-unsaved-${RUN}@example.invalid`;
    const start = new Date();
    const name = `press-unsaved-${RUN}`;
    // The first save is the hold, the second says that the email went.
    const { createToken } = AUTH_QUERY_FINGERPRINTS;
    const limit = emailLimit(failing(createToken, "ECONNRESET", 1, 1));
    expect(await limit.first(name, email, start)).toBe(true);
    await expect(limit.sent(after(start, 1))).resolves.toBeUndefined();
    expect(await firstRequest(name, email, after(start, 7.9))).toBe(false);
    expect(await firstRequest(name, email, after(start, 10))).toBe(true);
  });

  it("a request without a press name marks nothing as sent", async () => {
    const email = `press-none-${RUN}@example.invalid`;
    const limit = emailLimit(auth());
    expect(await limit.allow("checkout", email, new Date())).toBe(true);
    await limit.sent(new Date());
    const mine = identityTokenIdentifiers(await signupIdentityHmac(email));
    const marks = await rows(
      "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier LIKE 'signup-form-send:%'",
    );
    expect(marks.filter(({ identifier }) => mine.some((one) => one === identifier))).toEqual([]);
  });

  it("past forty markers a press goes on without one, and only the email limit counts", async () => {
    const email = `press-many-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const identifier = sendWindowIdentifier("signup-form-send", await signupIdentityHmac(email));
    const saved = async () =>
      (await rows("SELECT token FROM egghead_VerificationToken WHERE identifier = ?", [identifier]))
        .length;
    const press = async (name: string) => {
      const limit = emailLimit(auth());
      const first = await limit.first(name, email, start);
      if (first) await limit.sent(start);
      return first;
    };
    const names = Array.from({ length: 20 }, (_, index) => `press-many-${index}-${RUN}`);
    const answers = await mapInOrder(names, press);
    expect(answers).toEqual(names.map(() => true));
    expect(await saved()).toBe(40);
    // It can't tell a repeat of these any more, and still knows the ones it saved.
    expect([await press(`one-${RUN}`), await press(`one-${RUN}`)]).toEqual([true, true]);
    expect(await press(names[0] ?? "")).toBe(false);
    expect(await saved()).toBe(40);
    const ask = () => allowEmail(auth(), "checkout", email, start);
    expect([await ask(), await ask(), await ask(), await ask()]).toEqual([true, true, true, false]);
    warned.mockRestore();
  });

  it("one start as production wires it gives back its own press and slots, and nobody else's", async () => {
    const email = `limit-wired-${RUN}@example.invalid`;
    const now = new Date();
    const warned = warnings();
    const [one, two] = [runtimeSignupStartDeps(), runtimeSignupStartDeps()];
    expect(await one.firstRequest(`one-${RUN}`, email, now)).toBe(true);
    expect(await two.firstRequest(`two-${RUN}`, email, now)).toBe(true);
    expect(await one.allowEmail("checkout", email, now)).toBe(true);
    // A payment that lands meanwhile: this start then asks for the note.
    expect(await one.allowEmail("payment", email, now)).toBe(true);
    expect(await two.allowEmail("checkout", email, now)).toBe(true);
    await one.giveBackEmail();
    expect(await firstRequest(`one-${RUN}`, email, now)).toBe(true);
    expect(await firstRequest(`two-${RUN}`, email, now)).toBe(false);
    const left = (kind: LimitedEmail) =>
      mapInOrder([1, 2, 3, 4], () => allowEmail(auth(), kind, email, now));
    // The other start's slot is still taken.
    expect(await left("checkout")).toEqual([true, true, false, false]);
    expect(await left("payment")).toEqual([true, true, true, false]);
    // Its email went, so its press stays taken when the first few seconds are over.
    await two.emailSent();
    expect(await firstRequest(`two-${RUN}`, email, after(now, 10))).toBe(false);
    warned.mockRestore();
  });

  describe("the whole start, with only the mail service's answer made up", () => {
    const POSTMARK = "https://api.postmarkapp.com/email";
    const answers = {
      "422": async () => new Response(null, { status: 422 }),
      "408": async () => new Response(null, { status: 408 }),
      "500": async () => new Response(null, { status: 500 }),
      "no answer": async () => Promise.reject(new Error("synthetic")),
    } as const;
    const people = {
      "a new address": {
        route: { kind: "cb_new" },
        before: async () => {},
        subject: "Continue to your egghead membership",
      },
      "an existing account": {
        route: { kind: "existing_cb_account" },
        before: async (email: string) => {
          await pool().query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
            randomUUID(),
            email,
          ]);
        },
        subject: "Sign in to egghead",
      },
      "someone whose payment we have": {
        route: { kind: "cb_new" },
        before: async (email: string) => {
          await pool().query(
            "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, expiresAt) VALUES (?, ?, 'parked', DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 DAY))",
            [await signupIdentityHmac(email), randomUUID()],
          );
        },
        subject: "We received your egghead payment",
      },
    } as const;
    const cases = Object.entries(people).flatMap(([person, who]) =>
      Object.entries(answers).map(([answer, reply]) => ({ person, who, answer, reply })),
    );

    /** One person's starts. `press` is one request, as the form's action starts it: true
     * when it reached the mail service. */
    function starts(route: SignupRoute) {
      const email = `flow-${randomUUID()}@example.invalid`;
      vi.stubEnv("SEND_EMAILS", "true");
      vi.stubEnv("POSTMARK_API_KEY", "synthetic");
      vi.stubEnv("POSTMARK_FROM_EMAIL", "egghead <no-reply@example.invalid>");
      const post = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", post);
      const warned = warnings();
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => {
        for (const spy of [warned, failed]) spy.mockRestore();
        vi.unstubAllGlobals();
        vi.stubEnv("SEND_EMAILS", undefined);
      });
      const input = {
        emailNormalized: email,
        plan: "annual",
        origin: "https://egghead.example",
      } as const;
      const own = () => ({
        ...runtimeSignupStartDeps(),
        route: async () => route,
        classicSells: () => false,
      });
      const press = async (name: string) => {
        const already = post.mock.calls.length;
        await deferSignupStart({ ...input, press: name }, own);
        await mapInOrder(deferred.splice(0), (task) => task());
        return post.mock.calls.length - already === 1;
      };
      return { email, post, failed, press, input, own };
    }

    it.each(cases)("$person, and $answer", async ({ who, answer, reply }) => {
      const { email, post, failed, press } = starts(who.route);
      await who.before(email);
      const identifier = sendWindowIdentifier("signup-form-send", await signupIdentityHmac(email));
      const marks = async () =>
        (
          await rows("SELECT token FROM egghead_VerificationToken WHERE identifier = ?", [
            identifier,
          ])
        )
          .map(({ token }) => token)
          .toSorted((a, b) => String(a).localeCompare(String(b)));
      const both = ["held", "sent"]
        .map((state) => createHash("sha256").update(`${state}:the-first-press-of-it`).digest("hex"))
        .toSorted((a, b) => a.localeCompare(b));
      const repeats: boolean[] = [];
      post.mockImplementationOnce(async () => {
        // The mail service is slow, and the browser's next request comes meanwhile.
        const later = after(new Date(), 10);
        repeats.push(await firstRequest("the-first-press-of-it", email, later));
        return reply();
      });
      expect(await press("the-first-press-of-it")).toBe(true);
      expect(repeats).toEqual([false]);
      expect(await marks()).toEqual(answer === "422" ? [] : both);
      expect(failed.mock.calls).toEqual([
        ["[signup] Native signup email failed alert=signup-email-failed"],
      ]);
      // The browser sends the same request again.
      expect(await press("the-first-press-of-it")).toBe(answer === "422");
      expect(await press("the-first-press-of-it")).toBe(false);
      expect(await marks()).toEqual(both);
      // Three emails that went, or may have, and then no more.
      const later = ["a-second-press-of-it", "a-third-press-of-it", "a-fourth-press-of-it"];
      expect(await mapInOrder(later, press)).toEqual([true, true, false]);
      expect(failed).toHaveBeenCalledOnce();
      expect(new Set(post.mock.calls.map(([url]) => url))).toEqual(new Set([POSTMARK]));
      const sent = z.object({ To: z.literal(email), Subject: z.literal(who.subject) });
      for (const [, request] of post.mock.calls)
        sent.parse(JSON.parse(z.string().parse(request?.body)));
    });

    it.each(Object.entries(people))(
      "%s, while Postmark holds the address: a link lifts that, a note doesn't",
      async (person, who) => {
        const LIFT = "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete";
        const { email, post, failed, press } = starts(who.route);
        const why = vi.mocked(console.warn);
        await who.before(email);
        const asked: string[] = [];
        let held = true;
        post.mockImplementation(async (url, request) => {
          asked.push(url === LIFT ? "lift" : "send");
          if (url === LIFT) {
            expect(JSON.parse(z.string().parse(request?.body))).toEqual({
              Suppressions: [{ EmailAddress: email }],
            });
            held = false;
            return Response.json({ Suppressions: [{ EmailAddress: email, Status: "Deleted" }] });
          }
          return held
            ? Response.json({ ErrorCode: 406 }, { status: 422 })
            : Response.json({ ErrorCode: 0 });
        });
        await press("a-press-while-held");
        const link = person !== "someone whose payment we have";
        expect(asked).toEqual(link ? ["send", "lift", "send"] : ["send"]);
        expect(failed.mock.calls).toEqual(
          link ? [] : [["[signup] Native signup email failed alert=signup-email-failed"]],
        );
        // A note's refusal isn't read, so it doesn't say that the address is held.
        const said = () => why.mock.calls.filter(([text]) => String(text).includes("cause="));
        expect(said()).toEqual(link ? [] : [causeLine("refused")]);
        // It went after the lift, so the press counts, and only once.
        asked.length = 0;
        held = false;
        const later = ["a-second-press-of-it", "a-third-press-of-it", "a-fourth-press-of-it"];
        await mapInOrder(later, press);
        expect(asked).toEqual(link ? ["send", "send"] : ["send", "send", "send"]);
        if (!link) return;
        // It bounced, and the address is held again: no second lift today, and what doesn't
        // go doesn't count.
        await pool().query(
          "UPDATE egghead_VerificationToken SET expires = DATE_SUB(expires, INTERVAL 3 MINUTE) WHERE identifier LIKE 'hold-lift-send:%'",
        );
        const soon = after(new Date(), 16 * 60);
        await pool().query(
          "DELETE FROM egghead_VerificationToken WHERE identifier NOT LIKE 'hold-lift-send:%' AND expires < ?",
          [soon],
        );
        asked.length = 0;
        held = true;
        const pressed = ["a-fifth-press-of-it", "a-sixth-press-of-it", "a-seventh-press-of-it"];
        await mapInOrder([...pressed, "an-eighth-press-of-it"], press);
        expect(asked).toEqual(["send", "send", "send", "send"]);
        expect(said()).toEqual(Array.from({ length: 4 }, () => causeLine("held")));
      },
    );

    it("an email that fails before the mail service is asked uses up nothing", async () => {
      const { email, post, failed, press } = starts({ kind: "cb_new" });
      vi.stubEnv("POSTMARK_API_KEY", undefined);
      const names = Array.from({ length: 4 }, (_, index) => `press-without-a-key-${index}`);
      expect(await mapInOrder(names, press)).toEqual([false, false, false, false]);
      expect(failed.mock.calls).toEqual(
        names.map(() => ["[signup] Native signup email failed alert=signup-email-failed"]),
      );
      const mine = identityTokenIdentifiers(await signupIdentityHmac(email));
      const left = await rows(
        "SELECT identifier FROM egghead_VerificationToken WHERE identifier LIKE '%-send:%'",
      );
      expect(left.filter(({ identifier }) => mine.some((one) => one === identifier))).toEqual([]);
      // The same press goes on as soon as the key is back.
      vi.stubEnv("POSTMARK_API_KEY", "synthetic");
      expect(await press("press-without-a-key-0")).toBe(true);
      expect(post).toHaveBeenCalledOnce();
    });

    it("a server that dies after a slow first read leaves the press to the browser's next request", async () => {
      const { input, own } = starts({ kind: "cb_new" });
      const start = new Date();
      let clock = start;
      const request = (route: () => Promise<SignupRoute>) =>
        planSignupStartEmail(
          { ...input, press: "the-first-press-of-it" },
          { ...own(), route, now: () => clock },
        );
      // It made its link, and died before the email.
      const first = await request(async () => {
        clock = after(start, 3);
        return { kind: "cb_new" };
      });
      expect(first?.kind).toBe("continue_checkout");
      clock = after(start, 10);
      const next = await request(async () => ({ kind: "cb_new" }));
      expect(next?.kind).toBe("continue_checkout");
    });

    it("someone we can't sell to: only a note that may have gone uses up its five minutes", async () => {
      const { post, press, input, own } = starts({
        kind: "rails",
        reason: "live_rails_subscription",
      });
      // A click on an old link sends them back to pricing, with nothing sent.
      const quote = {
        selection: "sale",
        key: "a".repeat(64),
        interval: "annual",
        total: 8250,
      } as const;
      expect(await sendSignupStartNow({ ...input, quote }, own())).toBe("refused");
      expect(post).not.toHaveBeenCalled();
      post.mockImplementationOnce(answers["422"]);
      expect(await press("the-first-press-of-it")).toBe(true);
      post.mockImplementationOnce(answers["500"]);
      expect(await press("a-second-press-of-it")).toBe(true);
      expect(await press("a-third-press-of-it")).toBe(false);
    });
  });

  describe("one lift of Postmark's hold a day", () => {
    const HOUR = 60 * MINUTE;
    it("many at once get one, and it comes back after a day or when it's given back", async () => {
      const email = `lift-${RUN}@example.invalid`;
      const now = new Date();
      const answers = await Promise.all(Array.from({ length: 6 }, () => lift(email, now)));
      const got = answers.filter((answer) => typeof answer === "function");
      expect(got).toHaveLength(1);
      // The others wait for the one that got it.
      expect(answers.filter((answer) => answer === "just-asked")).toHaveLength(5);
      expect(await lift(email.toUpperCase(), at(now, 23 * 60))).toBeNull();
      expect(await lift(`other-${email}`, now)).not.toBeNull();
      await Promise.all(got.map((giveBack) => giveBack()));
      await untake(await lift(email, now));
      expect(await lift(email, now)).toBeTypeOf("function");
      expect(await lift(email, now)).toBe("just-asked");
      expect(await lift(email, new Date(now.getTime() + 24 * HOUR + 1000))).toBeTypeOf("function");
    });

    it("a request within two minutes of it waits for that one, and a later one doesn't", async () => {
      const email = `lift-again-${RUN}@example.invalid`;
      const now = new Date();
      expect(await lift(email, now)).toBeTypeOf("function");
      expect(await lift(email, after(now, 1))).toBe("just-asked");
      expect(await lift(email.toUpperCase(), after(now, 118))).toBe("just-asked");
      expect(await lift(email, after(now, 122))).toBeNull();
      expect(await lift(email, at(now, 60))).toBeNull();
      // Asking again doesn't make it any later.
      expect(await lift(email, after(now, 122))).toBeNull();
    });

    it("when that can't be read, the address had its lift: no second one", async () => {
      const email = `lift-unread-${RUN}@example.invalid`;
      expect(await lift(email)).toBeTypeOf("function");
      const client = auth();
      let calls = 0;
      const second: Parameters<typeof emailLimit>[0] = {
        execute: client.execute.bind(client),
        within: async (ms, work) => {
          calls += 1;
          if (calls === 2) throw new Error("ECONNRESET");
          return client.within(ms, work);
        },
      };
      expect(await lift(email, new Date(), second)).toBeNull();
      expect(calls).toBe(2);
    });

    it("the pricing form and an invitation share it, as production wires them", async () => {
      const [first, second] = [
        `lift-form-${RUN}@example.invalid`,
        `lift-team-${RUN}@example.invalid`,
      ];
      const form = runtimeSignupStartDeps();
      const { runtimeTeamInviteSignInDeps } =
        await import("../src/subscriptions/team-invite-signin");
      const invitation = runtimeTeamInviteSignInDeps();
      expect(await form.liftHold(first)).toBeTypeOf("function");
      expect(await invitation.liftHold(first)).toBe("just-asked");
      expect(await invitation.liftHold(second)).toBeTypeOf("function");
      expect(await form.liftHold(second)).toBe("just-asked");
      expect(await lift(second)).toBe("just-asked");
    });

    it("an email that didn't go gives its link back, not the lift", async () => {
      const email = `lift-kept-${RUN}@example.invalid`;
      const now = new Date();
      const limit = emailLimit(auth());
      expect(await limit.allow("signin", email, now)).toBe(true);
      expect(await limit.liftHold(email, now)).not.toBeNull();
      await limit.giveBack();
      const found = await rows(
        "SELECT identifier, token FROM egghead_VerificationToken WHERE identifier IN (?, ?)",
        [
          sendWindowIdentifier("signin-link-send", await signupIdentityHmac(email)),
          sendWindowIdentifier("hold-lift-send", await signupIdentityHmac(email)),
        ],
      );
      expect(found.map(({ identifier }) => String(identifier).split(":")[0])).toEqual([
        "hold-lift-send",
      ]);
    });

    it("the lift goes ahead when its mark can't be saved", async () => {
      const broken = failing(AUTH_QUERY_FINGERPRINTS.createToken, "ECONNRESET", 1);
      await untake(await lift(`lift-lost-${RUN}@example.invalid`, new Date(), broken));
    });
  });

  it("a slot that can't be given back doesn't keep the press", async () => {
    const email = `limit-half-${RUN}@example.invalid`;
    const now = new Date();
    const warned = warnings();
    const limit = emailLimit(failing(AUTH_QUERY_FINGERPRINTS.deleteTokenExpiring, "ECONNRESET", 1));
    expect(await limit.first(`half-${RUN}`, email, now)).toBe(true);
    expect(await limit.allow("signin", email, now)).toBe(true);
    await limit.giveBack();
    expect(await firstRequest(`half-${RUN}`, email, now)).toBe(true);
    const ask = () => allowEmail(auth(), "signin", email, now);
    expect([await ask(), await ask(), await ask()]).toEqual([true, true, false]);
    warned.mockRestore();
  });

  it("a press whose email certainly didn't go counts again, with its slot", async () => {
    const email = `press-back-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const name = `press-back-${RUN}`;
    const failed = emailLimit(auth());
    expect(await failed.first(name, email, start)).toBe(true);
    expect(await failed.allow("checkout", email, start)).toBe(true);
    // The browser's second try found the first one still at work, and gives nothing back.
    const again = emailLimit(auth());
    expect(await again.first(name, email, start)).toBe(false);
    await again.giveBack();
    expect(await emailLimit(auth()).first(name, email, start)).toBe(false);
    await failed.giveBack();
    expect(await emailLimit(auth()).first(name, email, start)).toBe(true);
    const ask = () => allowEmail(auth(), "checkout", email, start);
    expect([await ask(), await ask(), await ask(), await ask()]).toEqual([true, true, true, false]);
    warned.mockRestore();
  });

  it("a press goes on when its marker can't be saved", async () => {
    const limit = emailLimit(failing(AUTH_QUERY_FINGERPRINTS.createToken, "ECONNRESET", 1));
    const email = `press-lost-${RUN}@example.invalid`;
    expect(await limit.first(`press-lost-${RUN}`, email, new Date())).toBe(true);
    await expect(limit.giveBack()).resolves.toBeUndefined();
  });

  it("a give-back that fails is silent, and the slot frees itself later", async () => {
    const email = `limit-stuck-${RUN}@example.invalid`;
    const start = new Date();
    const warned = warnings();
    const limit = emailLimit(failing(AUTH_QUERY_FINGERPRINTS.deleteTokenExpiring, "ECONNRESET", 1));
    expect(await limit.allow("checkout", email, start)).toBe(true);
    await expect(limit.giveBack()).resolves.toBeUndefined();
    const ask = (now: Date) => allowEmail(auth(), "checkout", email, now);
    expect([await ask(start), await ask(start), await ask(start)]).toEqual([true, true, false]);
    expect(await ask(at(start, 16))).toBe(true);
    warned.mockRestore();
  });

  it("a marker that can't be parsed keeps its slot until it expires", async () => {
    const email = `limit-odd-${RUN}@example.invalid`;
    const now = new Date();
    const base = auth();
    const real = base.execute.bind(base);
    const odd = new Proxy(base, {
      get: (target, property) =>
        property === "execute"
          ? async (...args: Parameters<typeof real>) => {
              const [statement] = args;
              const read = typeof statement !== "string" && /^select/i.test(statement.sql);
              return read ? [[{ token: "sent-1", expires: "not a date" }], []] : real(...args);
            }
          : Reflect.get(target, property),
    });
    const warned = warnings();
    const ask = (time: Date) =>
      mapInOrder([1, 2, 3, 4], () => allowEmail(odd, "signin", email, time));
    expect(await ask(now)).toEqual([true, true, true, false]);
    expect(await ask(at(now, 14))).toEqual([false, false, false, false]);
    expect(await ask(at(now, 16))).toEqual([true, true, true, false]);
    warned.mockRestore();
  });
});

describe("invitee last-seat race (Astra r2 N2)", () => {
  it("one free seat and two invitees clicking at once: exactly one is seated, the other gets full and no account", async () => {
    const t = await team(2);
    const a = `a-${t.email}`;
    const b = `b-${t.email}`;
    const results = await Promise.all(
      [a, b].map((email) =>
        claimTeamInviteSeat({ subscriptionId: t.subscriptionId, email, key: null }, deps(cbNew)),
      ),
    );
    const statuses = results.map((result) => result.status).toSorted();
    expect(statuses).toEqual(["assigned", "full"]);
    const winner = results.find((result) => result.status === "assigned");
    assert.ok(winner && "userId" in winner);
    expect(await seated(t.subscriptionId)).toEqual([t.ownerId, winner.userId]);
    const loser = results[0]?.status === "full" ? a : b;
    expect(await usersWith(loser)).toEqual([]);
  });
});
