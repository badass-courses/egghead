import { z } from "zod";
import type { ShadowEvent } from "../shadow/projection";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { ConfirmationReader } from "./confirmation";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import { getGrantPeriodEnd, getGrantPeriodStart } from "./provider-period";
import type { ReplayLineageFacts } from "./replay-lineage";
import { dispatchGrantEvent, type GrantDependencies } from "./handler";
import type { GrantBoundary } from "./policy";
import { MemoryGrantStore, type GrantOutcome } from "./store";
import type { RailsGrantSnapshot } from "./read-snapshot";
import { mapInOrder } from "./in-order";
import type { PauseWaiverPolicy } from "./pause-waivers";

import type { TeamPeriodReader } from "./team-period";

const stateSchema = z.object({ status: z.string(), ended_at: z.number().nullish() }).passthrough();
const unjudgedReasons = new Set<string>([
  "zero_seat_policy_unknown",
  "grant_ambiguous",
  "deleted_grant",
  "missing_boundary",
  "team_period_lineage_missing",
  "team_period_lineage_ambiguous",
  "team_period_lineage_limit",
]);
const explainedReasons = new Set<string>([
  "zero_seat_policy_unknown",
  "map_missing",
  "map_ambiguous",
  "grant_ambiguous",
  "no_grant_found",
  "deleted_grant",
  "missing_boundary",
  "status_ineligible",
  "refund_active_unchanged",
]);

/** Offline proof: only a memory copy has a write API. Reuses the real dispatcher,
 * tenant/ownership checks, paid evidence and boundary policy. Source DB clients
 * are deliberately not accepted here. The observation clock stays fixed.
 */
export async function replayGrantCopy(input: {
  erasureSupportKey: string;
  events: ShadowEvent[];
  stripe: ShadowStripeReader;
  catalogue?: TenantCatalogue;
  pauseWaivers?: PauseWaiverPolicy;
  readTeamPeriod?: TeamPeriodReader;
  readConfirmation?: ConfirmationReader;
  lineageFacts?: ReplayLineageFacts;
  mapping: ReadonlyMap<string, readonly string[]>;
  grants: GrantBoundary[];
  rails: RailsGrantSnapshot[];
  now: number;
}) {
  if (!input.erasureSupportKey)
    throw new Error("Configured replay requires the suppression HMAC key");
  const store = new MemoryGrantStore(input.mapping, input.grants);
  const counts: Record<string, number> = {};
  const log = (summary: { counts: Record<string, number> }) => {
    for (const [key, value] of Object.entries(summary.counts))
      counts[key] = (counts[key] ?? 0) + value;
  };
  const deps: GrantDependencies = {
    stripe: input.stripe,
    store,
    log,
    erasureSupportKey: input.erasureSupportKey,
  };
  if (input.catalogue) deps.catalogue = input.catalogue;
  if (input.pauseWaivers) deps.pauseWaivers = input.pauseWaivers;
  if (input.readTeamPeriod) deps.readTeamPeriod = input.readTeamPeriod;
  if (input.readConfirmation) deps.readConfirmation = input.readConfirmation;
  const events = input.events.toSorted((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  const eventTypes: Partial<Record<ShadowEvent["type"], number>> = {};
  for (const event of events) eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
  const outcomes = new Map<string, GrantOutcome>();
  const grantTransitions: Array<{
    subscriptionSuffix: string;
    grantSuffix: string;
    eventType: ShadowEvent["type"];
    reason: string;
    before: number | null;
    after: number;
    previousPeriodStart: number | null;
  }> = [];
  const noRows = new Map<string, { subscriptionSuffix: string; reason: string }>();
  const subscriptions = new Set<string>();
  const terminalZeroSeats = new Set<string>();
  const singleSeatRefusals = new Map<
    string,
    { subscriptionSuffix: string; grantSuffix: string; reason: string }
  >();
  await mapInOrder(events, async (event) => {
    const result = await dispatchGrantEvent(event, deps, input.now);
    if (result.status !== "complete")
      throw new Error("Recorded replay did not produce unique complete receipts");
    for (const id of result.receipt.terminalZeroSeatSubscriptions) terminalZeroSeats.add(id);
    for (const row of result.receipt.outcomes) {
      subscriptions.add(row.subscriptionId);
      if (row.grantId) {
        outcomes.set(row.grantId, row);
        if (row.before !== undefined && row.before !== row.after && typeof row.after === "number")
          grantTransitions.push({
            subscriptionSuffix: row.subscriptionId.slice(-6),
            grantSuffix: row.grantId.slice(-6),
            eventType: event.type,
            reason: row.reason,
            before: row.before,
            after: row.after,
            previousPeriodStart: row.previousPeriodStart ?? null,
          });
        if (row.reason === "team_member_outside_previous_period" && row.sourceSeats === 1) {
          if (row.payerEvidence === "owner") throw new Error("Replay refused a proved payer");
          singleSeatRefusals.set(row.grantId, {
            subscriptionSuffix: row.subscriptionId.slice(-6),
            grantSuffix: row.grantId.slice(-6),
            reason: row.reason,
          });
        }
      } else
        noRows.set(`${row.subscriptionId}:${row.reason}`, {
          subscriptionSuffix: row.subscriptionId.slice(-6),
          reason: row.reason,
        });
    }
  });
  let duplicates = 0;
  await mapInOrder(events, async (event) => {
    if ((await dispatchGrantEvent(event, deps, input.now)).status !== "duplicate")
      throw new Error("Recorded duplicate produced a new write");
    duplicates++;
  });
  const reverse = new MemoryGrantStore(input.mapping, input.grants);
  await mapInOrder(events.toReversed(), (event) =>
    dispatchGrantEvent(event, { ...deps, store: reverse, log: () => {} }, input.now),
  );
  for (const row of store.grants.values())
    if (reverse.grants.get(row.id)?.expiresAt !== row.expiresAt)
      throw new Error("Recorded reverse-order replay diverged");

  const rails = new Map(input.rails.map((row) => [row.sourceId, row]));
  const original = new Map(input.grants.map((row) => [row.id, row]));
  const diffs: Array<{
    subscriptionSuffix: string;
    grantSuffix: string;
    before: number | null;
    after: number | null;
    stripePeriodEnd: number | null;
    stripeStatus: string;
    railsPeriodEnd: number | null;
    railsStatus: string | null;
    reason: string;
  }> = [];
  const unjudgedGrants: typeof diffs = [];
  const grantReadbacks: Array<
    (typeof diffs)[number] & {
      organizationGrant: boolean;
      deleted: boolean;
      payerEvidence: GrantBoundary["payerEvidence"];
      previousPeriodStart: number | null;
      extensionLimit: number | null;
    }
  > = [];
  const approvedPauseTopupProjection: Array<
    Omit<(typeof diffs)[number], "reason"> & { topupWouldSet: number | null }
  > = [];
  const observedSecond = Math.floor(input.now / 1000);
  // Only an actual deletion delivery selects ended_at. Other deliveries that
  // discover a fresh terminal status close at observation time, like policy.
  const deletionDeliveries = new Set(
    events
      .filter((event) => event.type === "customer.subscription.deleted")
      .map((event) => event.data.object.id),
  );
  let agreements = 0;
  let unexplained = 0;
  await mapInOrder([...subscriptions], async (id) => {
    const raw = await input.stripe.retrieve("subscriptions", id);
    const stripe = stateSchema.parse(raw);
    const period = getGrantPeriodEnd(raw);
    const independentStart =
      input.lineageFacts?.previousPeriodStart(id, getGrantPeriodStart(raw)) ?? null;
    for (const source of input.mapping.get(id) ?? []) {
      for (const row of [...store.grants.values()].filter((grant) => grant.sourceId === source)) {
        const sourceRow = rails.get(source);
        const before = original.get(row.id)?.expiresAt ?? null;
        const outcome = outcomes.get(row.id);
        const comparison = {
          subscriptionSuffix: id.slice(-6),
          grantSuffix: row.id.slice(-6),
          before,
          after: row.expiresAt,
          stripePeriodEnd: period,
          stripeStatus: stripe.status,
          railsPeriodEnd: sourceRow?.periodEnd ?? null,
          railsStatus: sourceRow?.status ?? null,
        };
        grantReadbacks.push({
          ...comparison,
          reason: outcome?.reason ?? "no_outcome",
          organizationGrant: row.organizationGrant,
          deleted: row.deleted,
          payerEvidence: row.payerEvidence ?? "unknown",
          previousPeriodStart: outcome?.previousPeriodStart ?? null,
          extensionLimit: outcome?.extensionLimit ?? null,
        });
        if (input.pauseWaivers?.hasSubscription(id))
          approvedPauseTopupProjection.push({
            ...comparison,
            topupWouldSet: sourceRow?.periodEnd ?? null,
          });
        if (outcome && unjudgedReasons.has(outcome.reason)) {
          unjudgedGrants.push({ ...comparison, reason: outcome.reason });
          continue;
        }
        const terminal = ["canceled", "unpaid", "incomplete_expired"].includes(stripe.status);
        const terminalBoundary = Math.min(
          before ?? observedSecond,
          deletionDeliveries.has(id)
            ? Math.min(stripe.ended_at ?? observedSecond, observedSecond)
            : observedSecond,
        );
        const statusAgrees =
          sourceRow !== undefined &&
          ((["active", "past_due"].includes(stripe.status) &&
            ["active", "past_due"].includes(sourceRow.status)) ||
            (terminal && sourceRow.status === stripe.status && row.expiresAt === terminalBoundary));
        if (statusAgrees && row.expiresAt === period && sourceRow?.periodEnd === period) {
          agreements++;
          continue;
        }
        let reason = "unexplained";
        if (terminal && row.expiresAt === terminalBoundary)
          reason =
            sourceRow && ["active", "past_due", "trialing"].includes(sourceRow.status)
              ? "rails_stale_status_terminal_in_stripe"
              : "terminal_status_ends_access_not_paid_period";
        else if (
          statusAgrees &&
          period !== null &&
          outcome?.evidenceKind === "renewal_in_progress" &&
          outcome.extensionLimit !== undefined &&
          row.expiresAt === Math.min(period, outcome.extensionLimit)
        )
          reason = "renewal_collection_window";
        else if (
          stripe.status === "past_due" &&
          outcome?.evidenceKind === "renewal_retries_exhausted" &&
          outcome.invoiceLinePeriodStart !== undefined &&
          row.expiresAt ===
            Math.min(before ?? Infinity, Math.max(outcome.invoiceLinePeriodStart, observedSecond))
        )
          reason =
            row.expiresAt !== before
              ? "renewal_retries_exhausted_end"
              : "renewal_retries_exhausted";
        else if (
          outcome?.reason === "team_member_outside_previous_period" &&
          independentStart !== null &&
          before !== null &&
          before < independentStart &&
          row.expiresAt === before
        )
          reason = "team_member_outside_previous_period";
        else if (outcome?.reason === "renewal_not_collecting" && row.expiresAt === before)
          reason = "renewal_not_collecting";
        else if (
          stripe.status === "active" &&
          outcome?.evidenceKind === "renewal_retries_exhausted" &&
          row.expiresAt === before
        )
          reason = "renewal_retries_exhausted";
        else if (
          outcome?.reason === "paid_evidence_missing" &&
          outcome.evidenceReason &&
          outcome.evidenceReason !== "not_extension_event" &&
          outcome.evidenceReason !== "status_ineligible"
        )
          reason = `paid_evidence_${outcome.evidenceReason}${outcome.invoiceStatus ? `_${outcome.invoiceStatus}` : ""}`;
        else if (outcome && explainedReasons.has(outcome.reason)) reason = outcome.reason;
        else if (row.deleted) reason = "deleted_grant";
        if (reason === "unexplained") unexplained++;
        diffs.push({ ...comparison, reason });
      }
    }
  });
  return {
    events: events.length,
    eventTypes,
    pauseWaiverManifestSha256: input.pauseWaivers?.manifestSha256 ?? null,
    receipts: store.receipts.size,
    duplicates,
    reverseOrderConverged: true,
    subscriptions: subscriptions.size,
    agreements,
    singleSeatNonOwnerCutoffRefusals: [...singleSeatRefusals.values()],
    grantReadbacks,
    grantTransitions,
    explainedDifferences: diffs.length - unexplained,
    unexplained,
    counts,
    differences: diffs,
    unjudgedGrants,
    approvedPauseTopupProjection,
    noRowRefusals: [...noRows.values()],
    terminalZeroSeatSubscriptions: terminalZeroSeats.size,
    terminalZeroSeatSubscriptionSuffixes: [...terminalZeroSeats].map((id) => id.slice(-6)),
  };
}
