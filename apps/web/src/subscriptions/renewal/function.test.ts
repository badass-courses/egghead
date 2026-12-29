import { afterEach, describe, expect, it, vi } from "vitest";
import { emitRenewalReport, runScheduledRenewals, type RenewalBatchInput } from "./batch";
import {
  RENEWAL_FUNCTION_OPTIONS,
  alertRenewalOnRetriesExhausted,
  RENEWAL_FUNCTION_ID,
  yearlySubscriptionRenewal,
} from "../../inngest/subscription-renewal";
import { FixedMessageError } from "../alerts";
import baseline from "./rails-baseline.json";

const day = "2026-03-08";
const timestamp = Date.parse(`${day}T06:10:00Z`);
function fixture() {
  const never = vi.fn(async () => []);
  const input: RenewalBatchInput = {
    firstDay: day,
    untilDay: undefined,
    baselineTotal: 0,
    enabled: () => true,
    discover: never,
    backlog: never,
    attempt: async () => "sent",
  };
  return { input, never };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("scheduled function guard and report branches", () => {
  it.each([undefined, "", "tomorrow", "2026-02-30", "2026-1-01"])(
    "invalid watermark %j is alerted before reads",
    async (firstDay) => {
      const { input, never } = fixture();
      const report = vi.fn(async () => {});
      expect(await runScheduledRenewals({ ...input, timestamp, firstDay, report })).toMatchObject({
        status: "failed",
        activationBlocked: true,
        alerts: [{ code: "renewal-cutover-day-invalid", level: "error" }],
      });
      expect(never).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledTimes(1);
    },
  );
  it.each([undefined, Number.NaN])(
    "invalid scheduled clock %j queues a function-level alert",
    async (clock) => {
      const { input, never } = fixture();
      const report = vi.fn(async () => {});
      expect(await runScheduledRenewals({ ...input, timestamp: clock, report })).toMatchObject({
        status: "failed",
        alerts: [{ code: "renewal-schedule-clock-invalid" }],
      });
      expect(never).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalledTimes(1);
    },
  );
  it("before-watermark sending warns at a lower level without discovery", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { input, never } = fixture();
    await runScheduledRenewals({
      ...input,
      timestamp,
      firstDay: "2026-03-09",
      report: async (output) => {
        emitRenewalReport(output);
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).toContain("warning=renewal-before-cutover");
  });
  it("zero candidates against a positive Rails cohort baseline alerts; an inactive baseline does not", async () => {
    const { input } = fixture();
    const report = vi.fn(async () => {});
    expect(
      await runScheduledRenewals({ ...input, timestamp, baselineTotal: 135, report }),
    ).toMatchObject({
      activationBlocked: true,
      alerts: expect.arrayContaining([
        { code: "renewal-unexpected-empty", level: "error", day, baselineTotal: 135 },
        { code: "renewal-low-count", level: "warning", day },
      ]),
    });
    expect(
      await runScheduledRenewals({ ...input, timestamp, baselineTotal: 0, report }),
    ).toMatchObject({ alerts: [] });
  });
  it("memoized end report emits failure alerts once on replay", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { input } = fixture();
    const completed = new Set<string>();
    // Models step.run('renewal-report'): a replay receives the cached completion.
    const report: Parameters<typeof runScheduledRenewals>[0]["report"] = async (output) => {
      if (!completed.has("renewal-report")) {
        emitRenewalReport(output);
        completed.add("renewal-report");
      }
    };
    await runScheduledRenewals({ ...input, firstDay: "invalid", timestamp, report });
    await runScheduledRenewals({ ...input, firstDay: "invalid", timestamp, report });
    expect(errors).toHaveBeenCalledTimes(1);
  });
  it("off means no report, reads or configuration alerts", async () => {
    const { input, never } = fixture();
    const report = vi.fn(async () => {});
    expect(
      await runScheduledRenewals({
        ...input,
        enabled: () => false,
        firstDay: undefined,
        timestamp: undefined,
        report,
      }),
    ).toMatchObject({ status: "disabled", alerts: [] });
    expect(report).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
  });
  it.each([
    ["the first day of ours", day, undefined],
    ["a later one", "2026-03-01", undefined],
    ["the last one", "2026-03-01", "2026-03-09"],
    // Rails sends again by now, but these runs still make up for our last day.
    ["the day after the last one", "2026-03-01", day],
    ["two days after the last one", "2026-03-01", "2026-03-07"],
  ])("a day of ours without sending is an alarm: %s", async (_name, firstDay, untilDay) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { input, never } = fixture();
    const off = { ...input, enabled: () => false, timestamp, firstDay, untilDay };
    expect(
      await runScheduledRenewals({ ...off, report: async (output) => emitRenewalReport(output) }),
    ).toMatchObject({ status: "failed", activationBlocked: true });
    expect(errors.mock.calls).toEqual([
      [expect.stringMatching(/^\[egghead-subscriptions\] alert=renewal-day-not-sent /)],
    ]);
    expect(never).not.toHaveBeenCalled();
  });
  it.each([
    ["before the first day", "2026-03-09", undefined],
    ["once none of our days is left", "2026-03-01", "2026-03-06"],
  ])("switched off is quiet while Rails sends: %s", async (_name, firstDay, untilDay) => {
    const { input, never } = fixture();
    const report = vi.fn(async () => {});
    const off = { ...input, enabled: () => false, timestamp, firstDay, untilDay, report };
    expect(await runScheduledRenewals(off)).toMatchObject({ status: "disabled", alerts: [] });
    expect(report).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
  });
  it("reminds to switch sending off once none of our days is left", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { input, never } = fixture();
    const over = { ...input, timestamp, firstDay: "2026-03-01", untilDay: "2026-03-06" };
    expect(
      await runScheduledRenewals({ ...over, report: async (output) => emitRenewalReport(output) }),
    ).toMatchObject({ status: "handed-back" });
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/^\[egghead-subscriptions\] warning=renewal-handed-back /)],
    ]);
    expect(never).not.toHaveBeenCalled();
  });
  it.each([
    ["only the day to stop", undefined, day],
    ["a first day nobody can read", "9 March 2026", undefined],
    ["a day to stop nobody can read", "2026-03-01", "soon"],
    ["the same day twice", day, day],
    ["a day to stop before the first one", day, "2026-03-01"],
  ])(
    "days that don't make sense are an alarm, sending or not: %s",
    async (_name, firstDay, untilDay) => {
      const { input, never } = fixture();
      const report = vi.fn(async () => {});
      const run = (enabled: boolean) =>
        runScheduledRenewals({
          ...input,
          enabled: () => enabled,
          timestamp,
          firstDay,
          untilDay,
          report,
        });
      const alarm = { alerts: [{ code: "renewal-cutover-day-invalid", level: "error" }] };
      expect(await run(true)).toMatchObject(alarm);
      expect(await run(false)).toMatchObject(alarm);
      expect(report).toHaveBeenCalledTimes(2);
      expect(never).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["2026-03-09", undefined, "disabled"],
    [day, undefined, "failed"],
    ["2026-03-01", "2026-03-06", "disabled"],
  ])("the job itself reads both days: %j until %j", async (firstDay, untilDay, status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubEnv("EGGHEAD_RENEWAL_FIRST_DAY", firstDay);
    vi.stubEnv("EGGHEAD_RENEWAL_UNTIL_DAY", untilDay);
    const step = { run: async (_name: string, work: () => unknown) => work() };
    const job: unknown = Reflect.get(yearlySubscriptionRenewal, "fn");
    if (typeof job !== "function") throw new Error("Missing job");
    expect(await job({ event: { ts: timestamp }, step })).toMatchObject({ status, day });
  });
  it("installs the shared retries-exhausted hook and does not leak exception text", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(RENEWAL_FUNCTION_OPTIONS.onFailure).toBe(alertRenewalOnRetriesExhausted);
    RENEWAL_FUNCTION_OPTIONS.onFailure({
      error: new Error("private owner@example.invalid"),
      event: { data: { event: { name: "inngest/scheduled.timer" } } },
    });
    expect(JSON.stringify(errors.mock.calls)).toContain("alert=retries-exhausted");
    expect(JSON.stringify(errors.mock.calls)).toContain(RENEWAL_FUNCTION_ID);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("inngest/scheduled.timer");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("owner@example.invalid");
    expect(JSON.stringify(errors.mock.calls)).not.toContain('"message"');

    errors.mockClear();
    RENEWAL_FUNCTION_OPTIONS.onFailure({
      error: new FixedMessageError("Renewal Postmark key missing"),
      event: { data: { event: { name: "inngest/scheduled.timer" } } },
    });
    RENEWAL_FUNCTION_OPTIONS.onFailure({
      error: new Error("Renewal Postmark key missing"),
      event: {
        data: {
          error: { name: "Error", message: "Renewal Postmark key missing" },
          event: { name: "inngest/scheduled.timer" },
        },
      },
    });
    expect(errors.mock.calls).toEqual([
      [
        `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
          function: RENEWAL_FUNCTION_ID,
          stripeEventId: null,
          error: "FixedMessageError",
          message: "Renewal Postmark key missing",
        })}`,
      ],
      [
        `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
          function: RENEWAL_FUNCTION_ID,
          stripeEventId: null,
          error: "Error",
          message: "Renewal Postmark key missing",
        })}`,
      ],
    ]);
  });
  it("records 30 sequential Rails notice-day cohorts, not inferred historical delivery", () => {
    expect(baseline.counts).toHaveLength(30);
    expect(baseline.total).toBe(
      baseline.counts.reduce((total, row) => total + row.eligibleCount, 0),
    );
    expect(baseline.description).toContain("not delivery history");
    const effective = baseline.counts.filter((row) => row.eligibleCount > 0);
    expect(effective).toHaveLength(16);
    expect(baseline.total / effective.length).toBeCloseTo(8.4, 1);
    expect(Math.min(...effective.slice(1).map((row) => row.eligibleCount))).toBe(6);
    expect(effective[0]).toEqual({ noticeDay: "2026-11-16", eligibleCount: 1 });
  });
});
