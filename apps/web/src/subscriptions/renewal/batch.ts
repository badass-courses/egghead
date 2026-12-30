import { reportSubscriptionAlert, reportSubscriptionWarning } from "../alerts";
import { mapInOrder } from "../grants/in-order";
import { chicagoDay, renewalDays, renewalRunDays, type RenewalCandidate } from "./policy";
import type { RenewalBacklog } from "./journal";

export type RenewalAlert = {
  code: string;
  level: "error" | "warning";
  suffix?: string;
  day?: string;
  baselineTotal?: number;
};
export type RenewalBatchResult = {
  day: string | null;
  status: "disabled" | "failed" | "before-cutover" | "complete";
  counts: Record<string, number>;
  ownerMismatches: string[];
  activationBlocked: boolean;
  providerCircuit: "closed" | "open";
  unresolved: { ambiguous: number; stuckClaimed: number; scanFailed: number };
  alerts: RenewalAlert[];
};
export type RenewalBatchInput = {
  /** The first notice day that's ours, and the first one that Rails sends again, except for
   * plans we own. */
  firstDay: string | undefined;
  untilDay: string | undefined;
  baselineTotal: number;
  enabled(): boolean;
  discover(day: string): Promise<RenewalCandidate[]>;
  /** `ownPlansOnly`: Rails sends for all the others on that day. */
  attempt(candidate: RenewalCandidate, day: string, ownPlansOnly: boolean): Promise<string>;
  backlog(): Promise<RenewalBacklog[]>;
};
function result(day: string | null, status: RenewalBatchResult["status"]): RenewalBatchResult {
  return {
    day,
    status,
    counts: {},
    ownerMismatches: [],
    activationBlocked: false,
    providerCircuit: "closed",
    unresolved: { ambiguous: 0, stuckClaimed: 0, scanFailed: 0 },
    alerts: [],
  };
}
function failed(day: string | null, code: string) {
  const output = result(day, "failed");
  output.counts["failed"] = 1;
  output.activationBlocked = true;
  output.alerts.push({ code, level: "error" });
  return output;
}

/** Pure collection, not emission: Inngest emits these from one memoized end step.
 * Final candidate failure -> failed receipt -> next candidate. Existing rows are
 * never reclaimed. A run looks at three calendar days, but at none before our first. From
 * the day Rails sends again, only plans we own are ours. So the two runs after our last
 * whole day still make up for it, because Rails never looks back.
 * Rails is silent on our days, and about our own plans on every day, whether we send or
 * not. So from our first day on a run without sending is an alarm, and so are days nobody
 * can read.
 */
export async function runRenewalBatch(input: RenewalBatchInput & { day: string }) {
  const days = renewalDays(input);
  const enabled = input.enabled();
  if (days.state === "unset" && !enabled) return result(input.day, "disabled");
  if (days.state !== "set") return failed(input.day, "renewal-cutover-day-invalid");
  const { firstDay, untilDay } = days;
  const ourDays = renewalRunDays(input.day).filter((day) => day >= firstDay);
  if (!enabled)
    return ourDays.length === 0
      ? result(input.day, "disabled")
      : failed(input.day, "renewal-day-not-sent");
  if (ourDays.length === 0) {
    const output = result(input.day, "before-cutover");
    output.activationBlocked = true;
    output.alerts.push({ code: "renewal-before-cutover", level: "warning", day: input.day });
    return output;
  }
  const output = result(input.day, "complete");
  const count = (status: string) => {
    output.counts[status] = (output.counts[status] ?? 0) + 1;
  };
  await mapInOrder(ourDays, async (day) => {
    // Run-scoped machine: closed -- provider-error --> open. No reset in this run.
    if (output.providerCircuit === "open") return;
    const ownPlansOnly = untilDay !== null && day >= untilDay;
    let candidates: RenewalCandidate[];
    try {
      candidates = await input.discover(day);
    } catch {
      count("failed");
      output.alerts.push({ code: "renewal-discovery-failed", level: "error", day });
      return;
    }
    if (day === input.day && candidates.length === 0 && input.baselineTotal > 0) {
      // Cohort activity, not a claim that a delivery was historically made.
      output.alerts.push({
        code: "renewal-unexpected-empty",
        level: "error",
        day,
        baselineTotal: input.baselineTotal,
      });
      output.activationBlocked = true;
    }
    if (input.baselineTotal > 0 && candidates.length < 2)
      output.alerts.push({ code: "renewal-low-count", level: "warning", day });
    await mapInOrder(candidates, async (candidate) => {
      if (output.providerCircuit === "open") {
        count("provider-deferred");
        return;
      }
      let status: string;
      try {
        status = await input.attempt(candidate, day, ownPlansOnly);
      } catch {
        status = "failed";
      }
      count(status);
      if (status === "provider-error") output.providerCircuit = "open";
      const suffix = candidate.subscriptionId.slice(-8);
      if (status === "owner-mismatch") output.ownerMismatches.push(suffix);
      if (
        [
          "failed",
          "owner-mismatch",
          "owner-unreadable",
          "ambiguous",
          "stuck-claimed",
          "rejected",
          "provider-error",
        ].includes(status)
      )
        output.alerts.push({ code: `renewal-${status}`, level: "error", suffix });
    });
  });
  try {
    // Old unresolved claims remain visible even outside the discovery horizon.
    for (const row of await input.backlog()) {
      const status = row.state === "claimed" ? "stuck-claimed" : "ambiguous";
      if (row.state === "claimed") output.unresolved.stuckClaimed += 1;
      else output.unresolved.ambiguous += 1;
      output.alerts.push({ code: `renewal-${status}`, level: "error", suffix: row.suffix });
    }
  } catch {
    output.unresolved.scanFailed = 1;
    output.alerts.push({ code: "renewal-journal-scan-failed", level: "error" });
  }
  output.ownerMismatches = [...new Set(output.ownerMismatches)];
  if (output.alerts.some((alert) => alert.level === "error")) output.activationBlocked = true;
  output.alerts = [
    ...new Map(
      output.alerts.map((alert) => [JSON.stringify([alert.code, alert.suffix, alert.day]), alert]),
    ).values(),
  ];
  return output;
}

/** Caller must supply a memoized end-of-run report step; replays never page twice. */
export async function runScheduledRenewals(
  input: RenewalBatchInput & {
    timestamp: number | undefined;
    report(output: RenewalBatchResult): Promise<void>;
  },
) {
  if (!input.enabled() && renewalDays(input).state === "unset") return result(null, "disabled");
  const output =
    input.timestamp === undefined || !Number.isFinite(input.timestamp)
      ? failed(null, "renewal-schedule-clock-invalid")
      : await runRenewalBatch({ ...input, day: chicagoDay(new Date(input.timestamp)) });
  if (output.status !== "disabled") await input.report(output);
  return output;
}
export function emitRenewalReport(output: RenewalBatchResult) {
  const { alerts, ...summary } = output;
  console.info(JSON.stringify({ name: "subscription.renewal.batch", ...summary }));
  for (const { code, level, ...detail } of alerts) {
    if (level === "warning") reportSubscriptionWarning(code, detail);
    else reportSubscriptionAlert(code, detail);
  }
}
