import { accessGranted, strictPaidThroughRule } from "../ownership/access-rule";
import type { ShadowEvent, ShadowSubscription } from "../shadow/projection";
import type { PaidEvidence } from "./projection";
import type { TeamPeriodEvidence } from "./team-period";
import type { PayerEvidence } from "./payer-evidence";

export type GrantRoster =
  | { kind: "individual" }
  | { kind: "members"; hasLiveMembers: boolean; period: TeamPeriodEvidence };

export const IMPORTED_GRANT_SOURCE = "rails_account_subscription";
export const GRANT_WRITER_FLAG = "EGGHEAD_GRANT_WRITER_ENABLED";
export function grantWriterEnabled(env: Record<string, string | undefined> = process.env) {
  return env[GRANT_WRITER_FLAG] === "1";
}
export function terminalGrantEvent(
  eventType: ShadowEvent["type"],
  status: ShadowSubscription["status"],
) {
  return (
    eventType === "customer.deleted" ||
    eventType === "customer.subscription.deleted" ||
    ["canceled", "unpaid", "incomplete_expired"].includes(status)
  );
}
export type GrantBoundary = {
  id: string;
  sourceId: string;
  beneficiary: string;
  expiresAt: number | null;
  deleted: boolean;
  organizationGrant: boolean;
  teamBilling: boolean;
  payerEvidence?: PayerEvidence;
};
export type GrantDecision =
  | {
      action: "update";
      expiresAt: number;
      reason: "paid_extension" | "terminal_end" | "renewal_retries_exhausted_end";
    }
  | {
      action: "skip";
      reason:
        | "zero_seat_policy_unknown"
        | "unknown_team_roster"
        | "deleted_grant"
        | "missing_boundary"
        | "status_ineligible"
        | "refund_active_unchanged"
        | "paid_evidence_missing"
        | "boundary_unchanged"
        | "renewal_retries_exhausted"
        | "renewal_not_collecting"
        | "team_member_outside_previous_period"
        | "team_period_lineage_missing"
        | "team_period_lineage_ambiguous";
    };

/** Existing rows only, epoch seconds. Terminal -> closed; collecting -> bounded;
 * exhaustion -> closed even without a terminal event; paid -> full period.
 * An exhaustion close is the sole non-terminal shortening transition.
 */
export function decideGrantBoundary(input: {
  eventType: ShadowEvent["type"];
  subscription: ShadowSubscription;
  grant: GrantBoundary;
  evidence: PaidEvidence;
  endedAt: number | null;
  now: number;
  roster?: GrantRoster;
}): GrantDecision {
  const { eventType, subscription: sub, grant, now, evidence } = input;
  if (grant.deleted) return { action: "skip", reason: "deleted_grant" };
  if (terminalGrantEvent(eventType, sub.status)) {
    const terminalAt =
      eventType === "customer.subscription.deleted" ? Math.min(input.endedAt ?? now, now) : now;
    const expiresAt = Math.min(grant.expiresAt ?? terminalAt, terminalAt);
    return expiresAt === grant.expiresAt
      ? { action: "skip", reason: "boundary_unchanged" }
      : { action: "update", expiresAt, reason: "terminal_end" };
  }
  if (eventType.startsWith("charge.")) return { action: "skip", reason: "refund_active_unchanged" };
  if (evidence.kind === "retries_exhausted") {
    if (sub.status !== "past_due") return { action: "skip", reason: "renewal_retries_exhausted" };
    const end = Math.max(evidence.periodStart, now);
    const expiresAt = Math.min(grant.expiresAt ?? end, end);
    return expiresAt === grant.expiresAt
      ? { action: "skip", reason: "renewal_retries_exhausted" }
      : { action: "update", expiresAt, reason: "renewal_retries_exhausted_end" };
  }
  if (sub.seats === 0 && !(input.roster?.kind === "members" && input.roster.hasLiveMembers))
    return { action: "skip", reason: "zero_seat_policy_unknown" };
  if (grant.expiresAt === null) return { action: "skip", reason: "missing_boundary" };
  if (
    !accessGranted(
      strictPaidThroughRule.evaluate({
        status: sub.status,
        paidThroughAt: sub.currentPeriodEnd,
        now,
      }),
    )
  )
    return { action: "skip", reason: "status_ineligible" };
  if (sub.roster === "unknown" && !grant.organizationGrant && input.roster?.kind !== "members")
    return { action: "skip", reason: "unknown_team_roster" };
  if (sub.currentPeriodEnd === null) return { action: "skip", reason: "missing_boundary" };
  const target =
    evidence.kind === "renewal_in_progress"
      ? Math.min(sub.currentPeriodEnd, evidence.extensionLimit)
      : sub.currentPeriodEnd;
  if (target <= grant.expiresAt) return { action: "skip", reason: "boundary_unchanged" };
  if (evidence.kind === "refused")
    return {
      action: "skip",
      reason:
        evidence.reason === "renewal_not_collecting"
          ? "renewal_not_collecting"
          : "paid_evidence_missing",
    };
  if (
    input.roster?.kind === "members" &&
    !grant.organizationGrant &&
    grant.payerEvidence === "not-owner"
  ) {
    if (input.roster.period.kind === "refused")
      return { action: "skip", reason: input.roster.period.reason };
    if (grant.expiresAt < input.roster.period.previousPeriodStart)
      return { action: "skip", reason: "team_member_outside_previous_period" };
  }
  return { action: "update", expiresAt: target, reason: "paid_extension" };
}
