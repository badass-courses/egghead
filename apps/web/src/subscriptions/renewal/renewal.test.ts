import { describe, it, expect, vi, afterEach } from "vitest";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { cbBornCustomerMetadata } from "@egghead/core/owner-timeline";
import {
  chicagoDay,
  paymentFailedRenewal,
  renewalCandidate,
  renewalDay,
  renewalDays,
  renewalRunAt,
} from "./policy";
import { attemptRenewal, renewalCandidates, type RenewalDeps } from "./handler";
import type { JournalState, RenewalJournal } from "./journal";
import { blockListAnswer, renewalEmail, renewalSuppression, sendRenewalNotice } from "./delivery";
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
const movedBy = (timeline: string) => ({
  egghead_owner: timeline.split(";").at(-1)?.split("@")[0] ?? "",
  egghead_owner_timeline: timeline,
});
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
    confirmBlockListReadable: async () => {},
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
  it.each(["trialing", "active"])("writes to a plan that is %s", (status) => {
    expect(renewalCandidate(subscription({ status }), day, catalogue)).not.toBeNull();
    expect(paymentFailedRenewal(subscription({ status }), day, catalogue)).toBeNull();
  });
  it("doesn't tell somebody whose payment failed that their plan renews soon", async () => {
    const failed = subscription({ status: "past_due" });
    expect(renewalCandidate(failed, day, catalogue)).toBeNull();
    expect(paymentFailedRenewal(failed, day, catalogue)).not.toBeNull();
    // Nor when the payment fails between the list and the mail.
    const { deps, planned, send, states } = setup();
    deps.retrieveSubscription = async () => failed;
    expect(await attemptRenewal(deps, planned, day, false)).toBe("changed");
    expect(send).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });
  it.each([
    [undefined, undefined, { state: "unset" }],
    ["", "", { state: "unset" }],
    [day, undefined, { state: "set", firstDay: day, untilDay: null }],
    [day, "", { state: "set", firstDay: day, untilDay: null }],
    [day, "2026-02-22", { state: "set", firstDay: day, untilDay: "2026-02-22" }],
    [undefined, day, { state: "invalid" }],
    ["", day, { state: "invalid" }],
    [day, day, { state: "invalid" }],
    [day, "2026-02-20", { state: "invalid" }],
    [day, "2026-02-30", { state: "invalid" }],
    ["2026-02-30", undefined, { state: "invalid" }],
    ["2026-2-21", undefined, { state: "invalid" }],
    [`${day}\n`, undefined, { state: "invalid" }],
    [` ${day}`, undefined, { state: "invalid" }],
    ["  ", undefined, { state: "invalid" }],
    [day, "  ", { state: "invalid" }],
    ["  ", "  ", { state: "invalid" }],
    [day, " 2026-02-22", { state: "invalid" }],
    [`${day}T00:00:00Z`, undefined, { state: "invalid" }],
  ])("reads the days %j and %j as %j", (firstDay, untilDay, expected) => {
    expect(renewalDays({ firstDay, untilDay })).toEqual(expected);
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
    expect(await attemptRenewal(deps, planned, day, false)).toBe("disabled");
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
        await Promise.all([
          attemptRenewal(deps, planned, day, false),
          attemptRenewal(deps, planned, day, false),
        ])
      ).toSorted(),
    ).toEqual(["stuck-claimed", "sent"].toSorted());
    expect(await attemptRenewal(deps, planned, day, false)).toBe("duplicate");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("asks the block list about this owner and plan before the claim", async () => {
    const { deps, planned, states } = setup();
    const confirm = vi.fn<RenewalDeps["confirmBlockListReadable"]>(async () => {
      expect(states.size).toBe(0);
    });
    deps.confirmBlockListReadable = confirm;
    expect(await attemptRenewal(deps, planned, day, false)).toBe("sent");
    expect(confirm.mock.calls).toEqual([[owner, planned]]);
  });
  it("without an answer from the block list nothing is claimed, and a retry sends", async () => {
    const { deps, planned, send, states, log } = setup();
    deps.confirmBlockListReadable = async () => {
      throw new Error("sensitive lookup details");
    };
    await expect(attemptRenewal(deps, planned, day, false)).rejects.toThrow(
      "Renewal attempt unavailable",
    );
    expect(states.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      [{ name: "subscription.renewal", suffix: "ynthetic", status: "blocklist-unreadable" }],
    ]);
    deps.confirmBlockListReadable = async () => {};
    expect(await attemptRenewal(deps, planned, day, false)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["ambiguous", false],
    ["claimed", true],
  ])(
    "without an answer after the claim no mail leaves and the row stays %s",
    async (state, down) => {
      for (const [name, value] of Object.entries(sender)) vi.stubEnv(name, value);
      vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-suppression-key-0123456789");
      const { deps, planned, states, log } = setup();
      const fetchEmail = vi.fn<typeof fetch>();
      deps.send = (recipient, candidate) =>
        sendRenewalNotice({
          recipient,
          subscriptionCreated: candidate.created,
          db: {
            execute: async () => {
              throw new Error("sensitive lookup details");
            },
          },
          apiKey: "synthetic-key",
          enabled: true,
          fetchEmail,
        });
      if (down)
        deps.journal.complete = async () => {
          throw new Error("sensitive journal details");
        };
      expect(await attemptRenewal(deps, planned, day, false)).toBe("ambiguous");
      expect(fetchEmail).not.toHaveBeenCalled();
      expect([...states.values()]).toEqual([state]);
      const suffix = "ynthetic";
      expect(log.mock.calls).toEqual([
        [{ name: "subscription.renewal", suffix, status: "blocklist-unreadable" }],
        [{ name: "subscription.renewal", suffix, status: "ambiguous" }],
      ]);
    },
  );
  it("network failure becomes ambiguous, is surfaced, and never auto-resent", async () => {
    const { deps, planned, send, log } = setup();
    send.mockRejectedValue(new Error("sensitive provider outcome"));
    expect(await attemptRenewal(deps, planned, day, false)).toBe("ambiguous");
    expect(await attemptRenewal(deps, planned, day, false)).toBe("ambiguous");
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
      expect(await attemptRenewal(deps, planned, day, false)).toBe(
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
      expect(await attemptRenewal(deps, planned, day, false)).toBe(status);
      expect(await attemptRenewal(deps, planned, day, false)).toBe(status);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it("failed claim prevents every mail attempt", async () => {
    const { deps, planned, send } = setup();
    deps.journal.claim = async () => {
      throw new Error("journal unavailable");
    };
    await expect(attemptRenewal(deps, planned, day, false)).rejects.toThrow(
      "Renewal attempt unavailable",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("crash after committed claim, even before mail, is never auto-reclaimed", async () => {
    const { deps, planned, send } = setup();
    await deps.journal.claim(planned);
    expect(await attemptRenewal(deps, planned, day, false)).toBe("stuck-claimed");
    expect(send).not.toHaveBeenCalled();
  });
  it("receipt write failure preserves no-resend claim", async () => {
    const { deps, planned, send } = setup();
    deps.journal.complete = async () => {
      throw new Error("db unavailable");
    };
    expect(await attemptRenewal(deps, planned, day, false)).toBe("ambiguous");
    expect(await attemptRenewal(deps, planned, day, false)).toBe("stuck-claimed");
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
    expect(["changed", "owner-mismatch"]).toContain(
      await attemptRenewal(deps, planned, day, false),
    );
    expect(send).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });
  describe("on a day Rails sends for everybody but the plans we own", () => {
    const run = renewalRunAt(day);
    it.each<[string, Record<string, string> | undefined, string]>([
      ["bought here", cbBornCustomerMetadata(), "sent"],
      ["moved to us in time", movedBy(`rails@0;cb@${run}`), "sent"],
      ["moved to us after Rails' run", movedBy(`rails@0;cb@${run + 1}`), "left-to-rails"],
      ["given back after our run", movedBy(`rails@0;cb@100;rails@${run + 1}`), "sent"],
      ["given back before it", movedBy(`rails@0;cb@100;rails@${run}`), "left-to-rails"],
      ["an old plan", {}, "left-to-rails"],
      ["no metadata at all", undefined, "left-to-rails"],
      ["an owner without a timeline", { egghead_owner: "cb" }, "owner-unreadable"],
      ["a timeline nobody can read", movedBy("rails@0;cb@soon"), "owner-unreadable"],
      ["an unreadable one of another site", { egghead_owner: "cb", site: "x" }, "owner-unreadable"],
      ["an old plan of another site", { site: "other" }, "left-to-rails"],
      ["ours, for another site", { ...cbBornCustomerMetadata(), site: "other" }, "owner-mismatch"],
    ])("%s", async (_case, metadata, status) => {
      const { deps, planned, send, states, log } = setup();
      deps.retrieveCustomer = async () => ({ id: "cus_synthetic", metadata });
      expect(await attemptRenewal(deps, planned, day, true)).toBe(status);
      expect(send).toHaveBeenCalledTimes(status === "sent" ? 1 : 0);
      expect(states.size).toBe(status === "sent" ? 1 : 0);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ status }));
      // On a day of ours nobody asks whose plan it is.
      const ours = setup();
      ours.deps.retrieveCustomer = async () => ({ id: "cus_synthetic", metadata });
      expect(await attemptRenewal(ours.deps, ours.planned, day, false)).toBe(
        metadata?.["site"] ? "owner-mismatch" : "sent",
      );
    });
    it("a customer who is gone is a person's question, whoever had the plan", async () => {
      const { deps, planned, send } = setup();
      deps.retrieveCustomer = async () => ({ id: "cus_synthetic", deleted: true });
      expect(await attemptRenewal(deps, planned, day, true)).toBe("owner-mismatch");
      expect(send).not.toHaveBeenCalled();
    });
    it.each([
      ["2026-01-15", "2026-01-15T06:10:00Z"],
      ["2026-07-15", "2026-07-15T05:10:00Z"],
      // Clocks change at 2:00 on these two, after the run.
      ["2026-03-08", "2026-03-08T06:10:00Z"],
      ["2026-03-09", "2026-03-09T05:10:00Z"],
      ["2026-11-01", "2026-11-01T05:10:00Z"],
      ["2026-11-02", "2026-11-02T06:10:00Z"],
    ])("the run of %s starts at %s", (window, at) => {
      expect(renewalRunAt(window)).toBe(Date.parse(at) / 1000);
    });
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

/** One suppression row. By default it was lifted by a sign-in, so it names no account. */
const tombstone = (row: Record<string, unknown>) => ({
  liftedAt: null,
  railsReturnedAt: null,
  railsReturnedUserId: null,
  reErasedAt: null,
  ...row,
});

describe("subscription-renewal tombstone exception", () => {
  const now = 500_000;
  const check = (
    rows: unknown[],
    created = 200,
    key: string | undefined = "synthetic-key",
    ownerRailsUserId: string | null = null,
  ) =>
    renewalSuppression({
      db: { execute: async () => [rows, []] },
      ownerRailsUserId,
      subscriptionCreated: created,
      key,
      now: () => now,
    });
  it("allows no tombstone, or only a strictly later subscription after lift", async () => {
    expect(await check([])(owner.email)).toBe(false);
    expect(
      await check([tombstone({ liftedAt: new Date(100_000), reErasedAt: null })])(owner.email),
    ).toBe(false);
  });
  it("re-erasure defeats a newer subscription even if stale lift metadata remains", async () => {
    expect(
      await Promise.all(
        [new Date(100_000), new Date(150_000), new Date(600_000)].map((reErasedAt) =>
          check([tombstone({ liftedAt: new Date(100_000), reErasedAt })])(owner.email),
        ),
      ),
    ).toEqual([true, true, true]);
    expect(
      await check([tombstone({ liftedAt: new Date(100_000), reErasedAt: new Date(50_000) })])(
        owner.email,
      ),
    ).toBe(false);
    expect(
      await check([tombstone({ liftedAt: new Date(100_000), reErasedAt: "unreadable" })])(
        owner.email,
      ),
    ).toBe(true);
  });
  it.each([null, new Date(200_000), new Date(300_000), new Date(600_000), "malformed"])(
    "suppresses active/equal/older/invalid lift %s",
    async (liftedAt) => {
      expect(await check([tombstone({ liftedAt, reErasedAt: null })])(owner.email)).toBe(true);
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
      ownerRailsUserId: null,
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
      .mockResolvedValueOnce([[tombstone({ liftedAt: null, reErasedAt: null })], []]);
    const suppressed = renewalSuppression({
      db: { execute },
      ownerRailsUserId: null,
      subscriptionCreated: 200,
      key: "synthetic-key",
      now: () => now,
    });
    expect(await suppressed(owner.email)).toBe(false);
    expect(await suppressed(owner.email)).toBe(true);
  });
  it("named transport suppresses old/active tombstones, permits a new post-lift purchase, and has no generic override", async () => {
    for (const [key, value] of Object.entries(sender)) vi.stubEnv(key, value);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-suppression-key-0123456789");
    const fetchEmail = vi.fn(async () =>
      Response.json({ ErrorCode: 0, MessageID: "synthetic-message" }),
    );
    const input = {
      recipient: owner,
      subscriptionCreated: 200,
      db: { execute: async () => [[tombstone({ liftedAt: null, reErasedAt: null })], []] },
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
        db: {
          execute: async () => [[tombstone({ liftedAt: new Date(100_000), reErasedAt: null })], []],
        },
      }),
    ).toEqual({ status: "sent" });
    expect(fetchEmail).toHaveBeenCalledTimes(1);
  });
  describe("a plan older than the lift", () => {
    const lift = (row: Record<string, unknown> = {}) =>
      tombstone({
        liftedAt: new Date(300_000),
        railsReturnedAt: new Date(100_000),
        railsReturnedUserId: "20",
        ...row,
      });
    const older = (row: Record<string, unknown>, ownerRailsUserId: string | null) =>
      check([row], 200, "synthetic-key", ownerRailsUserId)(owner.email);
    it("is open when the lift names the Rails account that owns it", async () => {
      expect(await older(lift(), "20")).toBe(false);
      // Erased again, then back again, before the lift: the lift is the newest word.
      expect(await older(lift({ reErasedAt: new Date(50_000) }), "20")).toBe(false);
    });
    it.each<[string, Record<string, unknown>, string | null]>([
      ["lifted for another account", { railsReturnedUserId: "21" }, "20"],
      ["owned by the deleted account, from before the deletion", {}, "10"],
      ["whose owner has no Rails id", {}, null],
      ["lifted by a sign-in, which names no account", { railsReturnedUserId: null }, "20"],
      ["with no return time", { railsReturnedAt: null }, "20"],
      ["with a return time in the future", { railsReturnedAt: new Date(600_000) }, "20"],
      ["armed again since", { liftedAt: null, railsReturnedUserId: null }, "20"],
      ["erased again after the lift", { reErasedAt: new Date(400_000) }, "20"],
      ["erased again after the return", { reErasedAt: new Date(200_000) }, "20"],
      ["not lifted yet", { liftedAt: new Date(600_000) }, "20"],
    ])("stays blocked when %s", async (_case, row, ownerRailsUserId) => {
      expect(await older(lift(row), ownerRailsUserId)).toBe(true);
    });
    const ahead = new Date(500_001);
    const lateLift = lift({ liftedAt: ahead });
    it.each<[string, unknown[], string | null, "no answer" | "blocked"]>([
      ["a lift ahead of our clock", [lateLift], "20", "no answer"],
      ["a return ahead of our clock", [lift({ railsReturnedAt: ahead })], "20", "no answer"],
      ["a lift ahead of our clock for another account", [lateLift], "21", "blocked"],
      [
        "a lift ahead of our clock that names nobody",
        [tombstone({ liftedAt: ahead })],
        "20",
        "blocked",
      ],
      [
        "erased again with that lift",
        [lift({ liftedAt: ahead, reErasedAt: ahead })],
        "20",
        "blocked",
      ],
      [
        "erased again before a lift that is ahead of our clock",
        [lift({ liftedAt: ahead, railsReturnedAt: ahead, reErasedAt: new Date(400_000) })],
        "20",
        "blocked",
      ],
      [
        "erased long before a return that is ahead of our clock",
        [lift({ railsReturnedAt: ahead, reErasedAt: new Date(50_000) })],
        "20",
        "no answer",
      ],
      ["a second row that blocks", [lateLift, tombstone({})], "20", "blocked"],
      ["a first row that blocks", [tombstone({}), lateLift], "20", "blocked"],
      ["a second row that's open", [lateLift, lift()], "20", "no answer"],
    ])("asked about %s", async (_case, rows, ownerRailsUserId, answer) => {
      let clock = now;
      const ask = () =>
        blockListAnswer({
          db: { execute: async () => [rows, []] },
          key: "synthetic-suppression-key-0123456789",
          ownerRailsUserId,
          subscriptionCreated: 200,
          now: () => clock,
          email: owner.email,
        });
      if (answer === "blocked") {
        expect(await ask()).toBe(true);
        return;
      }
      await expect(ask()).rejects.toThrow("Renewal suppression lookup unavailable");
      clock = 500_001;
      expect(await ask()).toBe(false);
    });
    it("goes by the owner's address today, not the one that was lifted", async () => {
      const moved = "moved@example.invalid";
      const book = async (rows: Record<string, unknown>) => {
        const entries = await Promise.all(
          Object.entries(rows).map(
            async ([email, row]) => [await suppressionHmac(email, "synthetic-key"), row] as const,
          ),
        );
        const byHmac = new Map(entries);
        return renewalSuppression({
          db: {
            execute: async (_sql, values) => {
              const row = byHmac.get(String(values?.[0]));
              return [row === undefined ? [] : [row], []];
            },
          },
          key: "synthetic-key",
          ownerRailsUserId: "20",
          subscriptionCreated: 200,
          now: () => now,
        });
      };
      // Moved to an address that is blocked itself: the old lift doesn't follow them.
      const blocked = await book({ [owner.email]: lift(), [moved]: tombstone({}) });
      expect(await blocked(moved)).toBe(true);
      expect(await blocked(owner.email)).toBe(false);
      // Moved to one nobody blocked: an unlifted old address doesn't hold them back.
      const free = await book({ [owner.email]: tombstone({}) });
      expect(await free(moved)).toBe(false);
    });
    it("re-armed between the claim and the send, the notice doesn't go out", async () => {
      for (const [key, value] of Object.entries(sender)) vi.stubEnv(key, value);
      vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-suppression-key-0123456789");
      const fetchEmail = vi.fn(async () =>
        Response.json({ ErrorCode: 0, MessageID: "synthetic-message" }),
      );
      const { created } = subscription();
      const run = async (rearm: boolean) => {
        let row = lift({ liftedAt: new Date(created * 1000 + 1000) });
        const { deps, planned } = setup();
        const { journal } = deps;
        deps.journal = {
          ...journal,
          claim: async (key) => {
            const claimed = await journal.claim(key);
            if (rearm) row = tombstone({ reErasedAt: new Date(created * 1000 + 2000) });
            return claimed;
          },
        };
        deps.recipient = async () => ({ ...owner, legacyUserId: "20" });
        deps.send = (recipient, candidate) =>
          sendRenewalNotice({
            recipient,
            subscriptionCreated: candidate.created,
            db: { execute: async () => [[row], []] },
            apiKey: "synthetic-key",
            enabled: true,
            now: () => created * 1000 + 3000,
            fetchEmail,
          });
        return attemptRenewal(deps, planned, day, false);
      };
      expect(await run(true)).toBe("erased");
      expect(fetchEmail).not.toHaveBeenCalled();
      expect(await run(false)).toBe("sent");
      expect(fetchEmail).toHaveBeenCalledTimes(1);
    });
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
