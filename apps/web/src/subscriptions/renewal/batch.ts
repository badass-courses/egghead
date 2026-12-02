import { reportSubscriptionAlert } from "../alerts";
import { mapInOrder } from "../grants/in-order";
import { chicagoDayOffset, renewalRunDays, type RenewalCandidate } from "./policy";
import type { RenewalBacklog } from "./journal";

/** Three calendar windows: current notice day and the two missed notice days.
 * Each final step failure -> failed receipt -> next candidate, never batch abort.
 * Only absent journal rows can be retried. Claimed/terminal -> never reclaimed.
 */
export async function runRenewalBatch(input: {
  day: string;
  firstDay: string;
  enabled(): boolean;
  discover(day: string): Promise<RenewalCandidate[]>;
  attempt(candidate: RenewalCandidate, day: string): Promise<string>;
  backlog(): Promise<RenewalBacklog[]>;
}) {
  if (!input.enabled()) return { status: "disabled" } as const;
  // Never catch up notice days owned by the retired Rails sender.
  const firstDay = chicagoDayOffset(input.firstDay, 0);
  if (input.day < firstDay) return { status: "disabled" } as const;
  const counts: Record<string, number> = {};
  const count = (status: string) => {
    counts[status] = (counts[status] ?? 0) + 1;
  };
  await mapInOrder(
    renewalRunDays(input.day).filter((day) => day >= firstDay),
    async (day) => {
      let candidates: RenewalCandidate[];
      try {
        candidates = await input.discover(day);
      } catch {
        count("failed");
        reportSubscriptionAlert("renewal-discovery-failed", { day });
        return;
      }
      await mapInOrder(candidates, async (candidate) => {
        try {
          count(await input.attempt(candidate, day));
        } catch {
          // Includes final Inngest step/runtime-open failures, before our handler.
          count("failed");
          reportSubscriptionAlert("renewal-failed", { suffix: candidate.subscriptionId.slice(-8) });
        }
      });
    },
  );
  const unresolved = { ambiguous: 0, stuckClaimed: 0, scanFailed: 0 };
  try {
    // Scan independently of the three-day eligibility horizon: old stuck claims
    // must continue to alert until an operator reconciles them, never disappear.
    for (const row of await input.backlog()) {
      const status = row.state === "claimed" ? "stuck-claimed" : "ambiguous";
      if (row.state === "claimed") unresolved.stuckClaimed += 1;
      else unresolved.ambiguous += 1;
      reportSubscriptionAlert(`renewal-${status}`, { suffix: row.suffix });
    }
  } catch {
    unresolved.scanFailed = 1;
    reportSubscriptionAlert("renewal-journal-scan-failed");
  }
  return { day: input.day, counts, unresolved };
}
