import { afterEach, describe, expect, it, vi } from "vitest";
import { runRenewalBatch } from "./batch";
import { attemptRenewal, renewalCandidates, type RenewalDeps } from "./handler";
import { chicagoDayOffset, renewalRunDays } from "./policy";
import type { JournalState, RenewalJournal } from "./journal";

afterEach(() => vi.restoreAllMocks());
const day = "2026-03-08";
const key = (value: { subscriptionId: string; periodEnd: number }) =>
  `${value.subscriptionId}:${value.periodEnd}`;
function fixture() {
  const states = new Map<string, JournalState>();
  const rows = ["sub_synthetic_flaky", "sub_synthetic_healthy"].map((id) => ({
    id,
    customer: "cus_synthetic",
    created: 100,
    status: "active",
    cancel_at_period_end: false,
    current_period_end: Date.parse("2026-03-23T05:00:00Z") / 1000,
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
  }));
  const journal: RenewalJournal = {
    state: async (value) => states.get(key(value)) ?? null,
    claim: async (value) => {
      if (states.has(key(value))) return false;
      states.set(key(value), "claimed");
      return true;
    },
    complete: async (value, state) => {
      states.set(key(value), state);
    },
    unresolved: async () =>
      [...states].flatMap(([id, state]) =>
        state === "claimed" || state === "ambiguous"
          ? [{ suffix: id.split(":")[0]?.slice(-8) ?? "", state }]
          : [],
      ),
  };
  const broken = new Set(["sub_synthetic_flaky"]);
  const send = vi.fn(async () => ({ status: "sent" as const }));
  const deps: RenewalDeps = {
    enabled: () => true,
    subscriptions: async () => rows,
    retrieveSubscription: async (id) => {
      if (broken.has(id)) throw new Error("private database details");
      return rows.find((row) => row.id === id);
    },
    retrieveCustomer: async () => ({ id: "cus_synthetic" }),
    recipient: async () => ({
      userId: "owner",
      legacyUserId: null,
      email: "owner@example.invalid",
      firstName: "Owner",
    }),
    journal,
    send,
    log: vi.fn(),
    catalogue: { products: ["prod_synthetic"], prices: [] },
  };
  const run = (today: string) =>
    runRenewalBatch({
      firstDay: "2026-01-01",
      day: today,
      enabled: () => deps.enabled(),
      discover: (window) => renewalCandidates(deps, window),
      attempt: (candidate, window) => attemptRenewal(deps, candidate, window),
      backlog: () => journal.unresolved(),
    });
  return { run, deps, broken, send, states };
}
describe("isolated batch and missed-day catch-up", () => {
  it.each([1, 2])(
    "pre-claim failure does not strand later notices and catches up %i calendar days later",
    async (late) => {
      const alerts = vi.spyOn(console, "error").mockImplementation(() => {});
      const { run, broken, send } = fixture();
      expect(await run(day)).toMatchObject({ counts: { failed: 1, sent: 1 } });
      expect(send).toHaveBeenCalledTimes(1);
      broken.clear();
      expect(await run(chicagoDayOffset(day, late))).toMatchObject({
        counts: { sent: 1, duplicate: 1 },
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(await run(chicagoDayOffset(day, late))).toMatchObject({ counts: { duplicate: 2 } });
      expect(send).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify(alerts.mock.calls);
      expect(logged).toContain("[egghead-subscriptions] alert=renewal-failed");
      expect(logged).not.toContain("sub_synthetic_flaky");
      expect(logged).not.toContain("private database details");
      expect(logged).not.toContain("owner@example.invalid");
    },
  );
  it("uses previous Chicago calendar days across DST and year boundaries", () => {
    expect(renewalRunDays("2026-03-09")).toEqual(["2026-03-09", "2026-03-08", "2026-03-07"]);
    expect(renewalRunDays("2026-11-02")).toEqual(["2026-11-02", "2026-11-01", "2026-10-31"]);
    expect(renewalRunDays("2027-01-01")).toEqual(["2027-01-01", "2026-12-31", "2026-12-30"]);
  });
  it("cutover watermark excludes the previous Rails-owned days from catch-up", async () => {
    const discover = vi.fn(async () => []);
    const backlog = vi.fn(async () => []);
    const input = {
      firstDay: day,
      day,
      enabled: () => true,
      discover,
      backlog,
      attempt: async () => "sent",
    };
    await runRenewalBatch(input);
    expect(discover.mock.calls).toEqual([[day]]);
    discover.mockClear();
    backlog.mockClear();
    expect(await runRenewalBatch({ ...input, day: chicagoDayOffset(day, -1) })).toEqual({
      status: "disabled",
    });
    expect(discover).not.toHaveBeenCalled();
    expect(backlog).not.toHaveBeenCalled();
  });
  it("default off does not discover, attempt or scan the journal", async () => {
    const never = vi.fn(async () => {
      throw new Error("must not run");
    });
    expect(
      await runRenewalBatch({
        firstDay: "2026-01-01",
        day,
        enabled: () => false,
        discover: never,
        attempt: never,
        backlog: never,
      }),
    ).toEqual({ status: "disabled" });
    expect(never).not.toHaveBeenCalled();
  });
  it("final step failure and window discovery failure do not abort remaining work", async () => {
    const alerts = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, broken } = fixture();
    broken.clear();
    const discover = async (window: string) => {
      if (window === chicagoDayOffset(day, -1)) throw new Error("private");
      return renewalCandidates(deps, window);
    };
    const result = await runRenewalBatch({
      firstDay: "2026-01-01",
      day,
      enabled: () => true,
      discover,
      attempt: async (candidate) => {
        if (candidate.subscriptionId.endsWith("flaky")) throw new Error("final step failure");
        return "sent";
      },
      backlog: async () => [],
    });
    expect(result).toMatchObject({ counts: { failed: 2, sent: 1 } });
    expect(alerts).toHaveBeenCalledTimes(2);
  });
  it("old ambiguous and stuck claims keep alerting even outside the catch-up horizon", async () => {
    const alerts = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRenewalBatch({
      firstDay: "2026-01-01",
      day,
      enabled: () => true,
      discover: async () => [],
      attempt: async () => "sent",
      backlog: async () => [
        { suffix: "oldclaim", state: "claimed" },
        { suffix: "oldmaybe", state: "ambiguous" },
      ],
    });
    expect(result).toMatchObject({ unresolved: { ambiguous: 1, stuckClaimed: 1, scanFailed: 0 } });
    expect(alerts.mock.calls).toEqual([
      ['[egghead-subscriptions] alert=renewal-stuck-claimed {"suffix":"oldclaim"}'],
      ['[egghead-subscriptions] alert=renewal-ambiguous {"suffix":"oldmaybe"}'],
    ]);
  });
  it("an unavailable journal scan alerts rather than looking healthy", async () => {
    const alerts = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await runRenewalBatch({
        firstDay: "2026-01-01",
        day,
        enabled: () => true,
        discover: async () => [],
        attempt: async () => "sent",
        backlog: async () => {
          throw new Error("private");
        },
      }),
    ).toMatchObject({ unresolved: { scanFailed: 1 } });
    expect(JSON.stringify(alerts.mock.calls)).toContain("renewal-journal-scan-failed");
    expect(JSON.stringify(alerts.mock.calls)).not.toContain("private");
  });
});
