import { afterEach, describe, expect, it, vi } from "vitest";
import { emitRenewalReport, runRenewalBatch, type RenewalBatchInput } from "./batch";
import { attemptRenewal, renewalCandidates, type RenewalDeps } from "./handler";
import { cbBornCustomerMetadata } from "@egghead/core/owner-timeline";
import { chicagoDayOffset, renewalDays, renewalRunDays } from "./policy";
import type { JournalState, RenewalJournal } from "./journal";

afterEach(() => vi.restoreAllMocks());
const day = "2026-03-08";
const key = (value: { subscriptionId: string; periodEnd: number }) =>
  `${value.subscriptionId}:${value.periodEnd}`;
function fixture() {
  const states = new Map<string, JournalState>();
  const rows = ["sub_synthetic_flaky", "sub_synthetic_healthy"].map((id) => ({
    id,
    customer: `cus_${id}`,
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
    nearby: async () => null,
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
  const send = vi.fn<RenewalDeps["send"]>(async () => ({ status: "sent" }));
  const deps: RenewalDeps = {
    enabled: () => true,
    subscriptions: async () => rows,
    retrieveSubscription: async (id) => {
      if (broken.has(id)) throw new Error("private database details");
      return rows.find((row) => row.id === id);
    },
    retrieveCustomer: async (id) => ({ id }),
    recipient: async () => ({
      userId: "owner",
      legacyUserId: null,
      email: "owner@example.invalid",
      firstName: "Owner",
    }),
    journal,
    confirmBlockListReadable: async () => {},
    send,
    log: vi.fn(),
    catalogue: { products: ["prod_synthetic"], prices: [] },
  };
  const input: RenewalBatchInput = {
    firstDay: "2026-01-01",
    untilDay: undefined,
    baselineTotal: 0,
    enabled: () => deps.enabled(),
    discover: (window) => renewalCandidates(deps, window),
    attempt: (candidate, window, own) => attemptRenewal(deps, candidate, window, own),
    backlog: () => journal.unresolved(),
  };
  return {
    run: (today: string) => runRenewalBatch({ ...input, day: today }),
    input,
    deps,
    broken,
    send,
    states,
  };
}
describe("isolated collection, not replayed emission", () => {
  it.each([1, 2])(
    "pre-claim failure does not strand later notices and catches up %i calendar days later",
    async (late) => {
      const alerts = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const { run, broken, send } = fixture();
      const first = await run(day);
      expect(first).toMatchObject({ counts: { failed: 1, sent: 1 } });
      expect(alerts).not.toHaveBeenCalled();
      emitRenewalReport(first);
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
      for (const privateValue of [
        "sub_synthetic_flaky",
        "private database details",
        "owner@example.invalid",
      ])
        expect(logged).not.toContain(privateValue);
    },
  );
  it("writes the next day to somebody whose block list check gave no answer", async () => {
    const { run, broken, deps, send, states } = fixture();
    broken.clear();
    deps.confirmBlockListReadable = async () => {
      throw new Error("private database details");
    };
    const first = await run(day);
    expect(first).toMatchObject({ activationBlocked: true, counts: { failed: 2 } });
    expect(first.alerts.map((alert) => alert.code)).toContain("renewal-failed");
    expect(JSON.stringify(first)).not.toContain("private database details");
    // Nobody has a row, so nobody is lost.
    expect(states.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
    deps.confirmBlockListReadable = async () => {};
    expect(await run(chicagoDayOffset(day, 1))).toMatchObject({ counts: { sent: 2 } });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("one person without an answer doesn't keep the notice from the next one", async () => {
    const { run, broken, deps, send, states } = fixture();
    broken.clear();
    deps.confirmBlockListReadable = async (_recipient, candidate) => {
      if (candidate.subscriptionId === "sub_synthetic_flaky") throw new Error("no answer");
    };
    expect(await run(day)).toMatchObject({ counts: { failed: 1, sent: 1 } });
    expect(send.mock.calls).toMatchObject([
      [{ email: "owner@example.invalid" }, { subscriptionId: "sub_synthetic_healthy" }],
    ]);
    expect([...states.values()]).toEqual(["sent"]);
  });
  it("opens the provider circuit after one failure, leaves later rows unclaimed, and catches up after explicit recovery", async () => {
    const { input, deps, broken, states } = fixture();
    broken.clear();
    let ready = false;
    const provider = vi.fn(async () => ({
      status: ready ? ("sent" as const) : ("provider-error" as const),
    }));
    deps.send = provider;
    const discover = vi.fn((window: string) => input.discover(window));
    const run = (today: string) => runRenewalBatch({ ...input, day: today, discover });
    expect(await run(day)).toMatchObject({
      providerCircuit: "open",
      counts: { "provider-error": 1, "provider-deferred": 1 },
    });
    expect(discover.mock.calls).toEqual([[day]]);
    expect(states.size).toBe(1);
    expect([...states.values()]).toEqual(["provider-error"]);
    expect(provider).toHaveBeenCalledTimes(1);
    // Replay/persisted failure also opens the circuit, without another provider call.
    expect(await run(day)).toMatchObject({ providerCircuit: "open" });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(states.size).toBe(1);
    ready = true;
    const failedKey = [...states.keys()][0];
    if (!failedKey) throw new Error("Missing recovery fixture");
    states.delete(failedKey); // Explicit operator reset, never automatic reclaim.
    expect(await run(chicagoDayOffset(day, 1))).toMatchObject({
      providerCircuit: "closed",
      counts: { sent: 2 },
    });
    expect(provider).toHaveBeenCalledTimes(3);
    expect([...states.values()]).toEqual(["sent", "sent"]);
  });
  it.each([0, 1, 2])(
    "discovery count %i warns below two without blocking a one-candidate day",
    async (size) => {
      const { input, deps } = fixture();
      const candidates = (await renewalCandidates(deps, day)).slice(0, size);
      const output = await runRenewalBatch({
        ...input,
        day,
        firstDay: day,
        baselineTotal: 135,
        discover: async () => candidates,
        attempt: async () => "sent",
      });
      expect(output.alerts.filter((alert) => alert.code === "renewal-low-count")).toEqual(
        size < 2 ? [{ code: "renewal-low-count", level: "warning", day }] : [],
      );
      expect(output.activationBlocked).toBe(size === 0);
    },
  );
  it("uses previous Chicago calendar days across DST and year boundaries", () => {
    expect(renewalRunDays("2026-03-09")).toEqual(["2026-03-09", "2026-03-08", "2026-03-07"]);
    expect(renewalRunDays("2026-11-02")).toEqual(["2026-11-02", "2026-11-01", "2026-10-31"]);
    expect(renewalRunDays("2027-01-01")).toEqual(["2027-01-01", "2026-12-31", "2026-12-30"]);
  });
  it("cutover watermark excludes Rails-owned days and queues a lower-level early warning", async () => {
    const { input } = fixture();
    const discover = vi.fn(async () => []);
    const backlog = vi.fn(async () => []);
    await runRenewalBatch({ ...input, firstDay: day, day, discover, backlog });
    expect(discover.mock.calls).toEqual([[day]]);
    discover.mockClear();
    backlog.mockClear();
    const early = await runRenewalBatch({
      ...input,
      firstDay: day,
      day: chicagoDayOffset(day, -1),
      discover,
      backlog,
    });
    expect(early).toMatchObject({
      status: "before-cutover",
      alerts: [{ code: "renewal-before-cutover", level: "warning" }],
    });
    expect(discover).not.toHaveBeenCalled();
    expect(backlog).not.toHaveBeenCalled();
  });
  it.each([
    [-1, []],
    [0, [0]],
    [1, [1, 0]],
    [2, [2, 1, 0]],
    [40, [40, 39, 38]],
  ])(
    "run %i days from the day Rails sends again asks for our own plans only on the days %j",
    async (offset, own) => {
      const { input, deps } = fixture();
      const [candidate] = await renewalCandidates(deps, day);
      if (!candidate) throw new Error("Missing candidate");
      const attempt = vi.fn<RenewalBatchInput["attempt"]>(async () => "sent");
      const backlog = vi.fn(async () => []);
      const today = chicagoDayOffset(day, offset);
      const run = await runRenewalBatch({
        ...input,
        untilDay: day,
        day: today,
        discover: async () => [candidate],
        attempt,
        backlog,
      });
      // Always three days, and nobody is told to switch sending off.
      expect(run).toMatchObject({ status: "complete", counts: { sent: 3 }, alerts: [] });
      expect(attempt.mock.calls).toEqual(
        renewalRunDays(today).map((window, back) => [
          candidate,
          window,
          own.includes(offset - back),
        ]),
      );
      expect(backlog).toHaveBeenCalledOnce();
    },
  );
  it("goes on writing to people whose plan we own, and leaves the others to Rails", async () => {
    const { input, deps, broken, send, states } = fixture();
    broken.clear();
    deps.retrieveCustomer = async (id) => ({
      id,
      metadata: id === "cus_sub_synthetic_healthy" ? cbBornCustomerMetadata() : {},
    });
    const later = { ...input, untilDay: "2026-02-01", day };
    expect(await runRenewalBatch(later)).toMatchObject({
      status: "complete",
      activationBlocked: false,
      counts: { sent: 1, "left-to-rails": 1 },
      alerts: [],
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect([...states.keys()]).toEqual([expect.stringContaining("sub_synthetic_healthy:")]);
  });
  it.each([1, 2])(
    "makes up for our last day %i days later, though Rails sends again by then",
    async (late) => {
      const { input, broken, send } = fixture();
      const ours = { ...input, untilDay: chicagoDayOffset(day, 1) };
      expect(await runRenewalBatch({ ...ours, day })).toMatchObject({
        counts: { failed: 1, sent: 1 },
      });
      broken.clear();
      expect(await runRenewalBatch({ ...ours, day: chicagoDayOffset(day, late) })).toMatchObject({
        status: "complete",
        counts: { sent: 1, duplicate: 1 },
      });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
  it("a second first day after a way back never reaches into Rails' days", async () => {
    const { input } = fixture();
    const discover = vi.fn(async () => []);
    // Rails had the days up to yesterday. The old day to stop is gone, the new first day is set.
    await runRenewalBatch({ ...input, firstDay: day, untilDay: undefined, day, discover });
    expect(discover.mock.calls).toEqual([[day]]);
    // The new first day alone, while the old day to stop is still there: Rails sends.
    discover.mockClear();
    expect(
      await runRenewalBatch({ ...input, firstDay: day, untilDay: "2026-02-20", day, discover }),
    ).toMatchObject({ alerts: [{ code: "renewal-cutover-day-invalid", level: "error" }] });
    expect(discover).not.toHaveBeenCalled();
  });
  // Rails' spec has the same table (spec/services/egghead_mail_handover_spec.rb), so every
  // day has one sender on both sides. Change both or neither.
  it.each([
    [undefined, undefined, "rails"],
    ["", "", "rails"],
    ["2026-02-22", undefined, "rails"],
    ["2026-02-21", undefined, "web"],
    ["2026-02-21", "", "web"],
    ["2026-02-20", undefined, "web"],
    ["2026-02-01", "2026-02-22", "web"],
    ["2026-02-01", "2026-02-21", "rails"],
    ["2026-02-01", "2026-02-20", "rails"],
    [undefined, "2026-02-22", "unreadable"],
    ["", "2026-02-22", "unreadable"],
    ["  ", undefined, "unreadable"],
    ["  ", "  ", "unreadable"],
    ["2026-02-01", "  ", "unreadable"],
    [" 2026-02-01", undefined, "unreadable"],
    ["2026-02-01 ", undefined, "unreadable"],
    ["2026-02-01", " 2026-02-22", "unreadable"],
    ["2026-02-01\n", undefined, "unreadable"],
    ["2026-02-21", "2026-02-21", "unreadable"],
    ["2026-02-21", "2026-02-20", "unreadable"],
    ["2026-02-01", "2027-02-30", "unreadable"],
    ["2026-02-30", undefined, "unreadable"],
    ["2026-2-1", undefined, "unreadable"],
    ["2026-02-01T00:00:00Z", undefined, "unreadable"],
    ["2026-W05-7", undefined, "unreadable"],
    ["soon", undefined, "unreadable"],
  ])("from %j until %j: %s sends the notices of 2026-02-21", async (firstDay, untilDay, sender) => {
    const { input, deps } = fixture();
    const candidates = await renewalCandidates(deps, day);
    const attempt = vi.fn<RenewalBatchInput["attempt"]>(async () => "sent");
    const today = "2026-02-21";
    await runRenewalBatch({
      ...input,
      firstDay,
      untilDay,
      day: today,
      discover: async () => candidates,
      attempt,
    });
    // For every plan, not only for the ones we own.
    const everybody = attempt.mock.calls.filter(([, window, own]) => window === today && !own);
    expect(everybody).toHaveLength(sender === "web" ? candidates.length : 0);
    const invalid = renewalDays({ firstDay, untilDay }).state === "invalid";
    expect(invalid).toBe(sender === "unreadable");
  });
  it("default off performs no reads and queues no alert", async () => {
    const { input } = fixture();
    const never = vi.fn(async () => {
      throw new Error("must not run");
    });
    expect(
      await runRenewalBatch({
        ...input,
        day,
        firstDay: undefined,
        enabled: () => false,
        discover: never,
        attempt: never,
        backlog: never,
      }),
    ).toMatchObject({ status: "disabled", alerts: [] });
    expect(never).not.toHaveBeenCalled();
  });
  it("final step/discovery failures are collected without aborting other work", async () => {
    const { input, deps, broken } = fixture();
    broken.clear();
    const output = await runRenewalBatch({
      ...input,
      day,
      discover: async (window) => {
        if (window === chicagoDayOffset(day, -1)) throw new Error("private");
        return renewalCandidates(deps, window);
      },
      attempt: async (candidate) => {
        if (candidate.subscriptionId.endsWith("flaky")) throw new Error("private final failure");
        return "sent";
      },
    });
    expect(output).toMatchObject({ counts: { failed: 2, sent: 1 } });
    expect(output.alerts.map((alert) => alert.code).toSorted()).toEqual([
      "renewal-discovery-failed",
      "renewal-failed",
    ]);
    expect(JSON.stringify(output)).not.toContain("private");
  });
  it("old ambiguous/stuck rows stay visible, and duplicate alerts collapse by suffix", async () => {
    const { input, broken } = fixture();
    broken.clear();
    const output = await runRenewalBatch({
      ...input,
      day,
      attempt: async () => "ambiguous",
      backlog: async () => [
        { suffix: "ic_flaky", state: "ambiguous" },
        { suffix: "oldclaim", state: "claimed" },
      ],
    });
    expect(output).toMatchObject({ unresolved: { ambiguous: 1, stuckClaimed: 1, scanFailed: 0 } });
    expect(output.alerts.filter((alert) => alert.suffix === "ic_flaky")).toHaveLength(1);
    expect(
      output.alerts.some(
        (alert) => alert.code === "renewal-stuck-claimed" && alert.suffix === "oldclaim",
      ),
    ).toBe(true);
  });
  it("an unavailable journal scan is not a healthy empty backlog", async () => {
    const { input } = fixture();
    const output = await runRenewalBatch({
      ...input,
      day,
      discover: async () => [],
      backlog: async () => {
        throw new Error("private");
      },
    });
    expect(output).toMatchObject({
      unresolved: { scanFailed: 1 },
      alerts: [{ code: "renewal-journal-scan-failed", level: "error" }],
    });
    expect(JSON.stringify(output)).not.toContain("private");
  });
  it("an owner nobody can read is an error a person sees, and the others go on", async () => {
    const { input, deps, broken, send, states } = fixture();
    broken.clear();
    deps.retrieveCustomer = async (id) => ({
      id,
      metadata:
        id === "cus_sub_synthetic_healthy" ? cbBornCustomerMetadata() : { egghead_owner: "cb" },
    });
    const output = await runRenewalBatch({ ...input, untilDay: "2026-02-01", day });
    expect(output).toMatchObject({
      status: "complete",
      activationBlocked: true,
      counts: { sent: 1, "owner-unreadable": 1 },
      ownerMismatches: [],
      alerts: [{ code: "renewal-owner-unreadable", level: "error", suffix: "ic_flaky" }],
    });
    expect(send).toHaveBeenCalledTimes(1);
    // No row: repaired in time, the next runs can still send it.
    expect([...states.keys()]).toEqual([expect.stringContaining("sub_synthetic_healthy:")]);
  });
  it("owner mismatches count and list suffixes and block activation", async () => {
    const { input } = fixture();
    const output = await runRenewalBatch({ ...input, day, attempt: async () => "owner-mismatch" });
    expect(output).toMatchObject({ counts: { "owner-mismatch": 2 }, activationBlocked: true });
    expect(output.ownerMismatches).toEqual(["ic_flaky", "_healthy"]);
    expect(output.alerts.filter((alert) => alert.code === "renewal-owner-mismatch")).toHaveLength(
      2,
    );
    expect(JSON.stringify(output)).not.toContain("sub_synthetic");
  });
});
