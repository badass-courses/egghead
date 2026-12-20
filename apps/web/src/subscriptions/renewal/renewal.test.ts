import { describe, it, expect, vi, afterEach } from "vitest";
import { chicagoDay, renewalCandidate, renewalDay } from "./policy";
import { attemptRenewal, renewalCandidates, type RenewalDeps } from "./handler";
import type { JournalState, RenewalJournal } from "./journal";
import { renewalEmail, renewalSuppression, sendRenewalNotice } from "./delivery";
import { renewalRecipient } from "./recipient";
import { renewalSendingEnabled } from "./runtime";
import { RENEWAL_CRON } from "../../inngest/subscription-renewal";

const catalogue = { products: ["prod_synthetic"], prices: [] };
const day = "2026-02-21";
const periodEnd = Date.parse("2026-03-08T06:00:00Z") / 1000;
const owner = {
  userId: "synthetic_owner",
  legacyUserId: "7",
  email: "owner@example.invalid",
  firstName: "Owner Person",
};
function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_synthetic",
    customer: "cus_synthetic",
    created: 100,
    status: "active",
    cancel_at_period_end: false,
    current_period_end: periodEnd,
    metadata: {},
    items: {
      data: [
        {
          price: {
            id: "price_synthetic",
            product: "prod_synthetic",
            recurring: { interval: "year", interval_count: 1 },
          },
        },
      ],
    },
    ...overrides,
  };
}
const journalKey = (value: { subscriptionId: string; periodEnd: number }) =>
  `${value.subscriptionId}:${value.periodEnd}`;
/** Imported rows for the map query, native rows for the Subscription query. */
function chains(importedRows: unknown[], nativeRows: unknown[]) {
  return {
    execute: async (sql: string) => [
      sql.includes("FROM egghead_Subscription") ? nativeRows : importedRows,
      [],
    ],
  };
}
function fixtureDb(rows: unknown[]) {
  return {
    execute: async (sql: string) => [sql.includes("FROM egghead_Subscription") ? [] : rows, []],
  };
}
function setup() {
  const states = new Map<string, JournalState>();
  const journal: RenewalJournal = {
    nearby: async () => null,
    unresolved: async () => [],
    state: async (value) => states.get(journalKey(value)) ?? null,
    claim: async (value) => {
      if (states.has(journalKey(value))) return false;
      states.set(journalKey(value), "claimed");
      return true;
    },
    complete: async (value, state) => {
      states.set(journalKey(value), state);
    },
  };
  const send = vi.fn(async () => ({ status: "sent" as const }));
  const log = vi.fn();
  const deps: RenewalDeps = {
    enabled: () => true,
    subscriptions: async () => [subscription()],
    retrieveSubscription: async () => subscription(),
    retrieveCustomer: async () => ({ id: "cus_synthetic", metadata: {} }),
    recipient: async () => owner,
    journal,
    send,
    log,
    catalogue,
  };
  const planned = renewalCandidate(subscription(), day, catalogue);
  if (!planned) throw new Error("Invalid synthetic candidate");
  return { deps, planned, states, send, log };
}
afterEach(() => vi.unstubAllEnvs());

describe("Rails Chicago calendar and eligibility", () => {
  it.each([
    ["2026-02-21", "2026-03-08", "2026-03-08T06:00:00Z", "2026-03-09T04:59:59Z"],
    ["2026-10-17", "2026-11-01", "2026-11-01T05:00:00Z", "2026-11-02T05:59:59Z"],
    ["2026-12-20", "2027-01-04", "2027-01-04T06:00:00Z", "2027-01-05T05:59:59Z"],
  ])("includes both boundaries on %s, excluding adjacent seconds", (today, target, start, end) => {
    expect(renewalDay(today)).toBe(target);
    for (const timestamp of [Date.parse(start), Date.parse(end)])
      expect(
        renewalCandidate(subscription({ current_period_end: timestamp / 1000 }), today, catalogue),
      ).not.toBeNull();
    for (const timestamp of [Date.parse(start) - 1000, Date.parse(end) + 1000])
      expect(
        renewalCandidate(subscription({ current_period_end: timestamp / 1000 }), today, catalogue),
      ).toBeNull();
  });
  it("uses the scheduled Chicago day, not UTC or elapsed 24-hour periods", () => {
    expect(chicagoDay(new Date("2026-03-09T04:59:59Z"))).toBe("2026-03-08");
    expect(renewalDay("2028-02-14")).toBe("2028-02-29");
    expect(() => renewalDay("2026-02-30")).toThrow();
    expect(() => renewalDay("garbage")).toThrow();
  });
  it.each(["trialing", "active", "past_due"])("matches enabled Rails status %s", (status) => {
    expect(renewalCandidate(subscription({ status }), day, catalogue)).not.toBeNull();
  });
  it.each([
    { status: "canceled" },
    { status: "unpaid" },
    { status: "paused" },
    { status: "incomplete" },
    { status: "incomplete_expired" },
    { cancel_at_period_end: true },
    { metadata: { site: "other" } },
    { current_period_end: undefined },
    { items: { data: [] } },
  ])("rejects ineligible state %j", (override) => {
    expect(renewalCandidate(subscription(override), day, catalogue)).toBeNull();
  });
  it.each([
    { interval: "month", interval_count: 12 },
    { interval: "year", interval_count: 2 },
  ])("requires genuinely annual, not %j", (recurring) => {
    const sub = subscription();
    const entry = sub.items.data[0];
    if (!entry) throw new Error("Missing fixture item");
    Object.assign(entry.price, { recurring });
    expect(renewalCandidate(sub, day, catalogue)).toBeNull();
  });
  it("rejects foreign catalogue and mixed periods", () => {
    expect(renewalCandidate(subscription(), day, { products: [], prices: [] })).toBeNull();
    const sub = subscription();
    const entry = sub.items.data[0];
    if (!entry) throw new Error("Missing fixture item");
    expect(
      renewalCandidate(
        subscription({
          items: {
            data: [
              { ...entry, current_period_end: periodEnd },
              { ...entry, current_period_end: periodEnd + 1 },
            ],
          },
        }),
        day,
        catalogue,
      ),
    ).toBeNull();
  });
});

const sender = {
  EGGHEAD_RUNTIME: "production",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_ID: "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC",
  VERCEL_PROJECT_NAME: "egghead-web",
  VERCEL_PROJECT_PRODUCTION_URL: "egghead.io",
  SEND_EMAILS: "true",
  EGGHEAD_RENEWAL_SEND_ENABLED: "true",
};

describe("renewal sender", () => {
  it("requires egghead-web production, with or without the optional project name", () => {
    expect(renewalSendingEnabled(sender)).toBe(true);
    expect(renewalSendingEnabled({ ...sender, VERCEL_PROJECT_NAME: undefined })).toBe(true);
    expect(
      renewalSendingEnabled({ SEND_EMAILS: "true", EGGHEAD_RENEWAL_SEND_ENABLED: "true" }),
    ).toBe(false);
  });
  it.each([
    ["EGGHEAD_RENEWAL_SEND_ENABLED", undefined],
    ["EGGHEAD_RENEWAL_SEND_ENABLED", "false"],
    ["SEND_EMAILS", undefined],
    ["SEND_EMAILS", "false"],
    ["EGGHEAD_RUNTIME", undefined],
    ["EGGHEAD_RUNTIME", "beta"],
    ["EGGHEAD_RUNTIME", "local"],
    ["VERCEL_ENV", undefined],
    ["VERCEL_ENV", "preview"],
    ["VERCEL_PROJECT_ID", undefined],
    ["VERCEL_PROJECT_ID", "prj_other"],
    ["VERCEL_PROJECT_NAME", "beta-egghead"],
    ["VERCEL_PROJECT_NAME", "egghead-login-canary"],
    ["VERCEL_PROJECT_NAME", "course-builder-egghead"],
    ["VERCEL_PROJECT_PRODUCTION_URL", "beta.egghead.io"],
  ] as const)("refuses %s=%s even with the other settings approved", (key, value) => {
    expect(renewalSendingEnabled({ ...sender, [key]: value })).toBe(false);
  });
});

describe("durable attempt", () => {
  it("default off never reads Stripe, DB or mail; function carries the exact Chicago cron", async () => {
    const { deps, planned, send } = setup();
    deps.enabled = () => false;
    deps.retrieveSubscription = vi.fn(async () => {
      throw new Error("Must not read");
    });
    expect(await attemptRenewal(deps, planned, day)).toBe("disabled");
    expect(send).not.toHaveBeenCalled();
    expect(RENEWAL_CRON).toBe("TZ=America/Chicago 10 0 * * *");
  });
  it("claims before send and concurrent duplicate never sends twice", async () => {
    const { deps, planned, send, states } = setup();
    send.mockImplementation(async () => {
      expect([...states.values()]).toEqual(["claimed"]);
      return { status: "sent" };
    });
    expect(
      (
        await Promise.all([attemptRenewal(deps, planned, day), attemptRenewal(deps, planned, day)])
      ).toSorted(),
    ).toEqual(["stuck-claimed", "sent"].toSorted());
    expect(await attemptRenewal(deps, planned, day)).toBe("duplicate");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("network failure becomes ambiguous, is surfaced, and never auto-resent", async () => {
    const { deps, planned, send, log } = setup();
    send.mockRejectedValue(new Error("sensitive provider outcome"));
    expect(await attemptRenewal(deps, planned, day)).toBe("ambiguous");
    expect(await attemptRenewal(deps, planned, day)).toBe("ambiguous");
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(owner.email);
    expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive");
  });
  it.each(["sent", "claimed", "ambiguous"] as const)(
    "nearby %s period blocks a shifted-period send before any fresh reads",
    async (state) => {
      const { deps, planned, send } = setup();
      deps.journal.nearby = async () => state;
      const retrieve = vi.fn(async () => subscription());
      deps.retrieveSubscription = retrieve;
      expect(await attemptRenewal(deps, planned, day)).toBe(
        state === "sent" ? "period-duplicate" : state === "claimed" ? "stuck-claimed" : "ambiguous",
      );
      expect(retrieve).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["provider-error", "rejected"] as const)(
    "persisted %s stays visible without a second provider attempt",
    async (status) => {
      const { deps, planned } = setup();
      const send = vi.fn(async () => ({ status }));
      deps.send = send;
      expect(await attemptRenewal(deps, planned, day)).toBe(status);
      expect(await attemptRenewal(deps, planned, day)).toBe(status);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it("failed claim prevents every mail attempt", async () => {
    const { deps, planned, send } = setup();
    deps.journal.claim = async () => {
      throw new Error("journal unavailable");
    };
    await expect(attemptRenewal(deps, planned, day)).rejects.toThrow("Renewal attempt unavailable");
    expect(send).not.toHaveBeenCalled();
  });
  it("crash after committed claim, even before mail, is never auto-reclaimed", async () => {
    const { deps, planned, send } = setup();
    await deps.journal.claim(planned);
    expect(await attemptRenewal(deps, planned, day)).toBe("stuck-claimed");
    expect(send).not.toHaveBeenCalled();
  });
  it("receipt write failure preserves no-resend claim", async () => {
    const { deps, planned, send } = setup();
    deps.journal.complete = async () => {
      throw new Error("db unavailable");
    };
    expect(await attemptRenewal(deps, planned, day)).toBe("ambiguous");
    expect(await attemptRenewal(deps, planned, day)).toBe("stuck-claimed");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    "cancel",
    "customer-change",
    "period-change",
    "customer-mismatch",
    "missing-owner",
    "foreign-customer",
  ])("fresh %s skips before claim", async (change) => {
    const { deps, planned, send, states } = setup();
    if (change === "cancel")
      deps.retrieveSubscription = async () => subscription({ cancel_at_period_end: true });
    if (change === "customer-change")
      deps.retrieveSubscription = async () => subscription({ customer: "cus_other" });
    if (change === "period-change")
      deps.retrieveSubscription = async () => subscription({ current_period_end: periodEnd + 1 });
    if (change === "customer-mismatch") deps.retrieveCustomer = async () => ({ id: "cus_other" });
    if (change === "missing-owner") deps.recipient = async () => null;
    if (change === "foreign-customer")
      deps.retrieveCustomer = async () => ({ id: "cus_synthetic", metadata: { site: "other" } });
    expect(["changed", "owner-mismatch"]).toContain(await attemptRenewal(deps, planned, day));
    expect(send).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });
  it("deduplicates list results and filters nonannual subscriptions", async () => {
    const { deps } = setup();
    deps.subscriptions = async () => [
      subscription(),
      subscription(),
      subscription({ status: "canceled" }),
    ];
    expect(await renewalCandidates(deps, day)).toHaveLength(1);
  });
});

describe("subscription-renewal tombstone exception", () => {
  const now = 500_000;
  const check = (rows: unknown[], created = 200, key: string | undefined = "synthetic-key") =>
    renewalSuppression({
      db: { execute: async () => [rows, []] },
      subscriptionCreated: created,
      key,
      now: () => now,
    });
  it("allows no tombstone, or only a strictly later subscription after lift", async () => {
    expect(await check([])(owner.email)).toBe(false);
    expect(await check([{ liftedAt: new Date(100_000), reErasedAt: null }])(owner.email)).toBe(
      false,
    );
  });
  it("re-erasure defeats a newer subscription even if stale lift metadata remains", async () => {
    expect(
      await Promise.all(
        [new Date(100_000), new Date(150_000), new Date(600_000)].map((reErasedAt) =>
          check([{ liftedAt: new Date(100_000), reErasedAt }])(owner.email),
        ),
      ),
    ).toEqual([true, true, true]);
    expect(
      await check([{ liftedAt: new Date(100_000), reErasedAt: new Date(50_000) }])(owner.email),
    ).toBe(false);
    expect(
      await check([{ liftedAt: new Date(100_000), reErasedAt: "unreadable" }])(owner.email),
    ).toBe(true);
  });
  it.each([null, new Date(200_000), new Date(300_000), new Date(600_000), "malformed"])(
    "suppresses active/equal/older/invalid lift %s",
    async (liftedAt) => {
      expect(await check([{ liftedAt, reErasedAt: null }])(owner.email)).toBe(true);
    },
  );
  it("fails closed for missing key, identity, invalid clock, and DB failure", async () => {
    expect(await check([], 200, "")(owner.email)).toBe(true);
    expect(await check([])("")).toBe(true);
    expect(
      await Promise.all([NaN, -1, 501, 200.1].map((created) => check([], created)(owner.email))),
    ).toEqual([true, true, true, true]);
    const lookup = renewalSuppression({
      db: {
        execute: async () => {
          throw new Error("db");
        },
      },
      subscriptionCreated: 200,
      key: "synthetic-key",
      now: () => now,
    });
    expect(await lookup(owner.email)).toBe(true);
  });
  it("checks tombstone freshly on every attempt, including one added late", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ liftedAt: null, reErasedAt: null }], []]);
    const suppressed = renewalSuppression({
      db: { execute },
      subscriptionCreated: 200,
      key: "synthetic-key",
      now: () => now,
    });
    expect(await suppressed(owner.email)).toBe(false);
    expect(await suppressed(owner.email)).toBe(true);
  });
  it("named transport suppresses old/active tombstones, permits a new post-lift purchase, and has no generic override", async () => {
    for (const [key, value] of Object.entries(sender)) vi.stubEnv(key, value);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-key");
    const fetchEmail = vi.fn(async () =>
      Response.json({ ErrorCode: 0, MessageID: "synthetic-message" }),
    );
    const input = {
      recipient: owner,
      subscriptionCreated: 200,
      db: { execute: async () => [[{ liftedAt: null, reErasedAt: null }], []] },
      apiKey: "synthetic-key",
      now: () => now,
      enabled: false,
      fetchEmail,
    };
    expect(await sendRenewalNotice(input)).toEqual({ status: "disabled" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(await sendRenewalNotice({ ...input, enabled: true })).toEqual({ status: "erased" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(
      await sendRenewalNotice({
        ...input,
        enabled: true,
        db: { execute: async () => [[{ liftedAt: new Date(100_000), reErasedAt: null }], []] },
      }),
    ).toEqual({ status: "sent" });
    expect(fetchEmail).toHaveBeenCalledTimes(1);
  });
  it("keeps subject/copy/typos and escapes HTML interpolation without changing plain text", () => {
    const message = renewalEmail({ ...owner, firstName: "<&'\"$&" });
    expect(message.subject).toBe("🎉 Your egghead membership renews soon");
    expect(message.text).toContain("Hi <&'\"$&,");
    expect(message.html).toContain("&lt;&amp;'\"$&amp;");
    expect(message.text).toContain("employed at at the big name");
    expect(renewalEmail({ ...owner, firstName: null }).text).toMatch(/^Hi there,/);
  });
});

describe("recipient ownership", () => {
  function row(overrides: Record<string, unknown> = {}) {
    return {
      sourceId: "1",
      grantId: "grant_synthetic",
      userId: owner.userId,
      email: owner.email,
      name: "Owner Person",
      userFields: { legacyRailsUserId: "7" },
      organizationId: "org_synthetic",
      membershipFields: { hasAccountOwnerRole: true, legacyRailsUserId: "7" },
      ...overrides,
    };
  }

  it.each([null, "", "  ", "Mary Ann"])(
    "preserves stored name and applies the approved blank fallback: %j",
    async (name) => {
      const resolved = await renewalRecipient(
        fixtureDb([row({ name, userFields: { legacyRailsUserId: "7", firstName: "ignored" } })]),
        "sub_synthetic",
        "cus_synthetic",
      );
      expect(resolved?.firstName).toBe(name);
      if (!resolved) throw new Error("Missing synthetic owner");
      expect(renewalEmail(resolved).text).toContain(`Hi ${name?.trim() ? name : "there"},`);
    },
  );
  it("uses imported scoped owner, not seat beneficiary or billing email", async () => {
    expect(
      await renewalRecipient(
        fixtureDb([
          row(),
          row({
            userId: "seat",
            membershipFields: { hasAccountOwnerRole: false, legacyRailsUserId: "8" },
            userFields: { legacyRailsUserId: "8" },
          }),
        ]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).toEqual(owner);
  });
  it.each([
    [],
    [row({ membershipFields: { hasAccountOwnerRole: false } })],
    [row({ membershipFields: { hasAccountOwnerRole: true, legacyRailsUserId: "8" } })],
    [row(), row({ userId: "other" })],
    [row(), row({ sourceId: "2" })],
  ])("fails closed on absent/mismatched/ambiguous ownership", async (...rows) => {
    expect(await renewalRecipient(fixtureDb(rows), "sub_synthetic", "cus_synthetic")).toBeNull();
  });
  describe("adopted team: imported grants closed (PR 194 r2)", () => {
    const sourceId = "41";
    const closed = row({ sourceId, grantId: null, organizationId: null, membershipFields: null });
    const record = (overrides: Record<string, unknown> = {}) => ({
      state: "adopted",
      source: "rails_account_subscription",
      sourceId,
      organizationId: "org_synthetic",
      adoptedAt: 1,
      releasedAt: null,
      closedGrants: [{ id: "grant_synthetic", userId: null }],
      clearedMemberships: [],
      ...overrides,
    });
    const nativeOwner = (
      fields: Record<string, unknown>,
      overrides: Record<string, unknown> = {},
    ) => ({
      userId: owner.userId,
      email: owner.email,
      name: "Owner Person",
      userFields: {},
      subscriptionFields: { ownerId: owner.userId, ...fields },
      merchantCustomerId: "mc_synthetic",
      customerRowId: "mc_synthetic",
      customerId: "cus_synthetic",
      customerUserId: owner.userId,
      ...overrides,
    });
    const resolve = (importedRows: unknown[], nativeRows: unknown[]) =>
      renewalRecipient(chains(importedRows, nativeRows), "sub_synthetic", "cus_synthetic");

    it("the adopted owner is the recipient", async () => {
      expect((await resolve([closed], [nativeOwner({ handover: record() })]))?.userId).toBe(
        owner.userId,
      );
    });
    it.each([
      ["no native row", [closed], []],
      ["a missing handover", [closed], [nativeOwner({})]],
      ["an unparseable handover", [closed], [nativeOwner({ handover: { state: "adopted" } })]],
      [
        "a released handover",
        [closed],
        [nativeOwner({ handover: record({ state: "released", releasedAt: 2 }) })],
      ],
      [
        "a mismatched sourceId",
        [closed],
        [nativeOwner({ handover: record({ sourceId: `${sourceId}0` }) })],
      ],
      [
        "a banned owner",
        [closed],
        [nativeOwner({ handover: record() }, { userFields: { isBanned: true } })],
      ],
      [
        "an invalid email",
        [closed],
        [nativeOwner({ handover: record() }, { email: "not-an-email" })],
      ],
    ])("import closed with %s is nobody", async (_case, importedRows, nativeRows) => {
      expect(await resolve(importedRows, nativeRows)).toBeNull();
    });
    it.each([
      [
        "released, with live imported grants (a handback)",
        [row({ sourceId })],
        record({ state: "released", releasedAt: 2 }),
      ],
      ["adopted with no map row", [], record()],
      ["unparseable, with live imported grants", [row({ sourceId })], { state: "adopted" }],
    ])(
      "any handover record but a matching adoption is nobody: %s",
      async (_case, importedRows, handover) => {
        expect(await resolve(importedRows, [nativeOwner({ handover })])).toBeNull();
      },
    );
  });
  it("supports an individual beneficiary without an organization", async () => {
    expect(
      await renewalRecipient(
        fixtureDb([row({ organizationId: null, membershipFields: null })]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).toEqual(owner);
  });
});
