import { accessGranted, strictPaidThroughRule } from "../ownership/access-rule";
import type { ShadowEvent, ShadowSubscription } from "../shadow/projection";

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
  /** Imported organization billing row, not an inferred member assignment. */
  organizationGrant: boolean;
  teamBilling: boolean;
};
export type GrantDecision =
  | { action: "update"; expiresAt: number; reason: "paid_extension" | "terminal_end" }
  | {
      action: "skip";
      reason:
        | "zero_seat_policy_unknown"
        | "unknown_team_roster"
        | "deleted_grant"
        | "missing_boundary"
        | "past_due_retained"
        | "status_ineligible"
        | "cancel_at_period_end"
        | "refund_active_unchanged"
        | "paid_evidence_missing"
        | "boundary_unchanged";
    };

/** Existing rows only. All times are epoch seconds; equality is not paid access. */
export function decideGrantBoundary(input: {
  eventType: ShadowEvent["type"];
  subscription: ShadowSubscription;
  grant: GrantBoundary;
  paidEvidence: boolean;
  endedAt: number | null;
  now: number;
}): GrantDecision {
  const { eventType, subscription: sub, grant, now } = input;
  if (grant.deleted) return { action: "skip", reason: "deleted_grant" };
  const terminal = terminalGrantEvent(eventType, sub.status);
  if (terminal) {
    const terminalAt =
      eventType === "customer.subscription.deleted" ? Math.min(input.endedAt ?? now, now) : now;
    // NULL means unbounded in the existing entitlement reader. A terminal
    // subscription must close it, never preserve unlimited canceled access.
    const expiresAt = Math.min(grant.expiresAt ?? terminalAt, terminalAt);
    return expiresAt === grant.expiresAt
      ? { action: "skip", reason: "boundary_unchanged" }
      : { action: "update", expiresAt, reason: "terminal_end" };
  }
  if (sub.seats === 0) return { action: "skip", reason: "zero_seat_policy_unknown" };
  if (grant.expiresAt === null) return { action: "skip", reason: "missing_boundary" };
  if (sub.status === "past_due") return { action: "skip", reason: "past_due_retained" };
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
  if (eventType.startsWith("charge.")) return { action: "skip", reason: "refund_active_unchanged" };
  if (eventType === "customer.subscription.updated" && sub.cancelAtPeriodEnd)
    return { action: "skip", reason: "cancel_at_period_end" };
  if (sub.roster === "unknown" && !grant.organizationGrant)
    return { action: "skip", reason: "unknown_team_roster" };
  if (sub.currentPeriodEnd === null) return { action: "skip", reason: "missing_boundary" };
  if (sub.currentPeriodEnd <= grant.expiresAt)
    return { action: "skip", reason: "boundary_unchanged" };
  if (!input.paidEvidence) return { action: "skip", reason: "paid_evidence_missing" };
  return { action: "update", expiresAt: sub.currentPeriodEnd, reason: "paid_extension" };
}
