import { describe, expect, it } from "vitest";
import { decideGrantBoundary, type GrantBoundary } from "../grants/policy";
import type { ShadowSubscription } from "../shadow/projection";

const now = 1_800_000_000;
const previousStart = now - 60 * 86400;
const end = now + 30 * 86400;
const subscription: ShadowSubscription = {
  stripeSubscriptionId: "sub_synthetic_team",
  status: "active",
  currentPeriodEnd: end,
  expiresAt: new Date(end * 1000).toISOString(),
  targetSourceType: "rails_account_subscription",
  seats: 12,
  seatChange: { previous: 12, next: 12, delta: 0 },
  cancelAtPeriodEnd: false,
  billingAccess: false,
  accessVerdict: "unknown-team-roster",
  roster: "unknown",
  accessLaw: "synthetic",
};
const row: GrantBoundary = {
  id: "synthetic_member",
  sourceId: "7",
  beneficiary: "synthetic_member",
  expiresAt: now,
  deleted: false,
  organizationGrant: false,
  teamBilling: true,
  payerEvidence: "not-owner",
};
const roster = {
  hasLiveMembers: true,
  team: true,
  period: { kind: "proved" as const, previousPeriodStart: previousStart },
};
const paid = { kind: "paid" as const, invoiceId: "in_synthetic", invoiceStatus: "paid" as const };

function decide(
  grant: GrantBoundary = row,
  sub = subscription,
  evidence: Parameters<typeof decideGrantBoundary>[0]["evidence"] = paid,
) {
  return decideGrantBoundary({
    eventType: "invoice.paid",
    subscription: sub,
    grant,
    evidence,
    endedAt: null,
    now,
    roster,
  });
}

describe("CB-owned team roster boundaries", () => {
  it("renews every live member and org row without inferring membership from quantity", () => {
    for (const grant of [
      row,
      { ...row, id: "synthetic_second" },
      { ...row, organizationGrant: true },
    ])
      expect(decide(grant)).toMatchObject({ action: "update", expiresAt: end });
  });
  it("includes the exact previous-period start and refuses older lapsed members", () => {
    expect(decide({ ...row, expiresAt: previousStart })).toMatchObject({
      action: "update",
      expiresAt: end,
    });
    expect(decide({ ...row, expiresAt: previousStart - 1 })).toMatchObject({
      action: "skip",
      reason: "team_member_outside_previous_period",
    });
  });
  it("zero quantity with CB members follows Rails access, not seat availability", () => {
    expect(decide(row, { ...subscription, seats: 0 })).toMatchObject({
      action: "update",
      expiresAt: end,
    });
    expect(
      decide({ ...row, organizationGrant: true }, { ...subscription, seats: 0 }),
    ).toMatchObject({ action: "update", expiresAt: end });
  });
  it.each(["owner"] as const)("never denies a stale proved payer (%s)", (payerEvidence) => {
    expect(decide({ ...row, payerEvidence, expiresAt: previousStart - 1 })).toMatchObject({
      action: "update",
      expiresAt: end,
    });
  });
  it("unknown payer proof on a team row obeys the same age cutoff", () => {
    expect(
      decide({ ...row, payerEvidence: "unknown", expiresAt: previousStart - 1 }),
    ).toMatchObject({ action: "skip", reason: "team_member_outside_previous_period" });
    expect(
      decideGrantBoundary({
        eventType: "invoice.paid",
        subscription: { ...subscription, seats: 1 },
        grant: {
          ...row,
          teamBilling: false,
          payerEvidence: "unknown",
          expiresAt: previousStart - 1,
        },
        evidence: paid,
        endedAt: null,
        now,
        roster: { ...roster, team: false },
      }),
    ).toMatchObject({ action: "update", expiresAt: end });
  });
  it("missing lineage refuses known non-owner and unknown team proof, never proved payer", () => {
    for (const payerEvidence of ["owner", "unknown", "not-owner"] as const) {
      const result = decideGrantBoundary({
        eventType: "invoice.paid",
        subscription,
        grant: { ...row, payerEvidence },
        evidence: paid,
        endedAt: null,
        now,
        roster: {
          hasLiveMembers: true,
          team: true,
          period: { kind: "refused", reason: "team_period_lineage_missing" },
        },
      });
      expect(result).toMatchObject(
        payerEvidence !== "owner"
          ? { action: "skip", reason: "team_period_lineage_missing" }
          : { action: "update", expiresAt: end },
      );
    }
  });
  it("quantity one never turns a scoped non-owner into the payer", () => {
    expect(
      decide({ ...row, expiresAt: previousStart - 1 }, { ...subscription, seats: 1 }),
    ).toMatchObject({ action: "skip", reason: "team_member_outside_previous_period" });
    expect(
      decide(
        { ...row, payerEvidence: "owner", expiresAt: previousStart - 1 },
        { ...subscription, seats: 1 },
      ),
    ).toMatchObject({ action: "update", expiresAt: end });
  });
  it("trialing still never grants", () => {
    expect(decide(row, { ...subscription, status: "trialing", seats: 0 })).toMatchObject({
      action: "skip",
      reason: "status_ineligible",
    });
  });
  it("uses the same bounded collection limits as individual grants", () => {
    for (const invoiceStatus of ["draft", "open"] as const)
      expect(
        decide(row, subscription, {
          kind: "renewal_in_progress",
          invoiceId: "in_synthetic",
          invoiceStatus,
          nextPaymentAttempt: now + 3600,
          extensionLimit: now + 86400,
        }),
      ).toMatchObject({ action: "update", expiresAt: now + 86400 });
  });
  it("exhaustion and terminal close even older members; deleted rows stay deleted", () => {
    const old = { ...row, expiresAt: previousStart - 1 };
    expect(decide(old, { ...subscription, status: "canceled" })).toMatchObject({
      action: "skip",
      reason: "boundary_unchanged",
    });
    expect(
      decide(
        row,
        { ...subscription, status: "past_due" },
        {
          kind: "retries_exhausted",
          invoiceId: "in_synthetic",
          invoiceStatus: "open",
          periodStart: now - 100,
        },
      ),
    ).toMatchObject({ action: "skip", reason: "renewal_retries_exhausted" });
    expect(
      decide(
        { ...row, expiresAt: end },
        { ...subscription, status: "past_due" },
        {
          kind: "retries_exhausted",
          invoiceId: "in_synthetic",
          invoiceStatus: "open",
          periodStart: now - 100,
        },
      ),
    ).toMatchObject({ action: "update", expiresAt: now });
    expect(decide({ ...row, deleted: true })).toMatchObject({
      action: "skip",
      reason: "deleted_grant",
    });
  });
});
