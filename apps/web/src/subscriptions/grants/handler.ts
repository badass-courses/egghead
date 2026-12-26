import { erasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
import { z } from "zod";
import { shadowEventSchema, type ShadowEvent, type ShadowSubscription } from "../shadow/projection";
import { verifyShadowSignature } from "../shadow/handler";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import {
  decideGrantBoundary,
  grantWriterEnabled,
  terminalGrantEvent,
  type GrantBoundary,
  type GrantRoster,
} from "./policy";
import { projectFreshGrantEvent, type PaidEvidence } from "./projection";
import { mapInOrder } from "./in-order";
import { GrantIdentityDrift } from "./store";
import { identityDriftFault, configurationParkedFault } from "./parked-fault";
import { GrantSchemaMissing, GrantStoreUnavailable } from "./schema";
import { reportGrantWriterAlarm } from "./readiness";
import { logFingerprint, reportSubscriptionAlert } from "../alerts";
import type { GrantOutcome, GrantReceipt, GrantStore, GrantResolutionOptions } from "./store";
import type { PauseWaiverPolicy } from "./pause-waivers";
import type { ConfirmationReader } from "./confirmation";
import type { TeamPeriodEvidence, TeamPeriodReader } from "./team-period";

const evidenceKinds = {
  paid: "stripe_paid_invoice",
  renewal_in_progress: "renewal_in_progress",
  pause_waiver: "approved_pause_void",
  retries_exhausted: "renewal_retries_exhausted",
} as const;
const extensionReasons = {
  paid: "paid_extension",
  renewal_in_progress: "renewal_in_progress_extension",
  pause_waiver: "pause_void_extension",
  retries_exhausted: "renewal_retries_exhausted_end",
} as const;

const quantitySnapshot = z.object({
  quantity: z.number().int().nonnegative().optional(),
  items: z
    .object({
      data: z.array(
        z.object({ id: z.string().optional(), quantity: z.number().int().nonnegative() }),
      ),
    })
    .optional(),
});

/** Count the signed event's own quantity transition, not a stale event's old
 * value against a newer fetched quantity. Never translates quantity into seats.
 */
function quantityChanged(event: ShadowEvent) {
  if (event.type !== "customer.subscription.updated") return false;
  const previous = quantitySnapshot.safeParse(event.data.previous_attributes);
  const next = quantitySnapshot.safeParse(event.data.object);
  if (!previous.success || !next.success) return false;
  const nextQuantity =
    next.data.quantity ??
    (next.data.items?.data.length === 1 ? next.data.items.data[0]?.quantity : undefined);
  if (previous.data.quantity !== undefined && nextQuantity !== undefined)
    return previous.data.quantity !== nextQuantity;
  const oldItems = previous.data.items?.data;
  const newItems = next.data.items?.data;
  if (!oldItems || !newItems) return false;
  const before = new Map(oldItems.map((item, index) => [item.id ?? String(index), item.quantity]));
  const after = new Map(newItems.map((item, index) => [item.id ?? String(index), item.quantity]));
  return before.size !== after.size || [...before].some(([id, amount]) => after.get(id) !== amount);
}

function beneficiaryCounts(rows: GrantBoundary[]) {
  const counts = new Map<string, number>();
  for (const row of rows)
    if (!row.deleted) counts.set(row.beneficiary, (counts.get(row.beneficiary) ?? 0) + 1);
  return counts;
}
function extensionCandidates(rows: GrantBoundary[]) {
  const counts = beneficiaryCounts(rows);
  return rows.filter(
    (row) => !row.deleted && !row.erasureSentinel && counts.get(row.beneficiary) === 1,
  );
}
function sourceRoster(
  rows: GrantBoundary[],
  sub: ShadowSubscription,
  period: TeamPeriodEvidence,
): GrantRoster {
  const live = rows.filter((row) => !row.deleted && !row.organizationGrant);
  return {
    hasLiveMembers: live.length > 0,
    team:
      sub.roster === "unknown" ||
      sub.seats !== 1 ||
      live.length > 1 ||
      rows.some((row) => !row.deleted && row.teamBilling),
    period,
  };
}
function accessSubjects(
  snapshot: Awaited<ReturnType<typeof projectFreshGrantEvent>>,
  event: ShadowEvent,
) {
  return snapshot.record.reason === "rails-owner"
    ? snapshot.record.subscriptions.filter(
        (sub) =>
          terminalGrantEvent(event.type, sub.status) ||
          (!event.type.startsWith("charge.") && (sub.billingAccess || sub.status === "past_due")),
      )
    : [];
}
const missingLineage: TeamPeriodEvidence = {
  kind: "refused",
  reason: "team_period_lineage_missing",
};

/** Retry transient discovery/lock drift for three days of event age. */
export const IDENTITY_DRIFT_RETRY_SECONDS = 3 * 86400;
export interface GrantDependencies {
  stripe: ShadowStripeReader;
  store: GrantStore;
  erasureSupportKey?: string | undefined;
  catalogue?: TenantCatalogue;
  pauseWaivers?: PauseWaiverPolicy;
  readTeamPeriod?: TeamPeriodReader;
  readConfirmation?: ConfirmationReader;
  log: (summary: {
    name:
      | "subscription.grants.complete"
      | "subscription.grants.parked"
      | "subscription.grants.parked_duplicate";
    counts: Record<string, number>;
  }) => void;
}

/** Internal dispatcher for signature-verified delivery or explicit offline replay.
 * No HTTP caller can supply observations or bypass fresh reads through this API.
 */
export async function dispatchGrantEvent(
  raw: unknown,
  deps: GrantDependencies,
  now = Date.now(),
  resolution?: GrantResolutionOptions,
) {
  const event = shadowEventSchema.safeParse(raw);
  if (!event.success) return { status: "ignored" as const };
  const assertBinding = (snapshot: Awaited<ReturnType<typeof projectFreshGrantEvent>>) => {
    if (resolution?.expectedCustomerId) {
      const ids = snapshot.resolvedCustomerIds();
      if (ids.length !== 1 || ids[0] !== resolution.expectedCustomerId)
        throw new Error("Fresh resolution customer binding changed");
    }
  };
  let preparation: "pending" | "identity_only" | "ready" = "pending";
  let preflight: Awaited<ReturnType<typeof projectFreshGrantEvent>> | undefined;
  const periods = new Map<
    string,
    { start: number | null; needed: boolean; evidence: TeamPeriodEvidence }
  >();
  const result = await deps.store.process(
    event.data.id,
    async (transaction): Promise<GrantReceipt> => {
      const first = preflight;
      if (!first) throw new Error("Grant preflight missing");
      assertBinding(first);
      // Lock financial identity before grant rows, including the no-grant case.
      // The erasure pass locks in another order, so the two can deadlock. Either
      // side is safe to stop: this one answers 503 and Stripe delivers it again.
      // A parked receipt never updates access.
      const customers = first.customerIds();
      const park = async (
        customerId: string | null,
        reason:
          | "erasure_sentinel_user"
          | "config_missing_key"
          | "identity_drift" = "erasure_sentinel_user",
      ): Promise<GrantReceipt> => {
        const parked =
          reason === "config_missing_key"
            ? configurationParkedFault()
            : deps.erasureSupportKey
              ? await erasureSentinelSupportFault({ customerId, key: deps.erasureSupportKey })
              : {
                  ...(await erasureSentinelSupportFault({ customerId: null, key: undefined })),
                  customerRef: "unavailable",
                };
        return {
          eventId: event.data.id,
          observedAt: now,
          parked: reason === "identity_drift" ? identityDriftFault(parked.customerRef) : parked,
          projectionReason: first.record.reason,
          terminalZeroSeatSubscriptions: [],
          outcomes: [],
          skippedSubscriptions: 0,
          ownershipSkips: 0,
          tenantMetadataConflicts: 0,
          unresolvedDeletedCustomers: 0,
          ...(first.paidAfterEnd() ? { paidAfterEnd: true } : {}),
        };
      };
      const affected = accessSubjects(first, event.data);
      const accessCustomers = affected.flatMap((sub) => {
        const customer = first.customerForSubscription(sub.stripeSubscriptionId);
        return customer ? [customer] : [];
      });
      if (affected.length && !deps.erasureSupportKey)
        return park(accessCustomers[0] ?? null, "config_missing_key");
      try {
        const erasedCustomer = (await transaction.sentinelCustomers(accessCustomers))[0];
        if (erasedCustomer) return park(erasedCustomer);
      } catch (error) {
        if (error instanceof GrantIdentityDrift) {
          if (Math.floor(now / 1000) - event.data.created <= IDENTITY_DRIFT_RETRY_SECONDS)
            throw error;
          return park(error.customerId, "identity_drift");
        }
        throw error;
      }
      if (preparation !== "ready")
        throw new Error("Identity preview changed before locks; retry with full lineage");
      const mapping = new Map<string, string[]>();
      await mapInOrder(first.record.subscriptions, async (sub) => {
        mapping.set(sub.stripeSubscriptionId, await transaction.mappings(sub.stripeSubscriptionId));
      });
      const grants = await transaction.lockGrants([...mapping.values()].flat());
      if (first.record.reason === "rails-owner") {
        for (const sub of affected) {
          const sources = mapping.get(sub.stripeSubscriptionId) ?? [];
          if (
            sources.some((source) => (grants.get(source) ?? []).some((row) => row.erasureSentinel))
          ) {
            const customer = first.customerForSubscription(sub.stripeSubscriptionId);
            if (customer) return park(customer);
          }
        }
      }
      // Crucial ordering: serialize on existing grant rows THEN re-read Stripe.
      // Reading before waiting for locks lets an old paid worker overwrite a
      // newer cancellation. Event creation time is ownership evidence, not order.
      const fresh = await projectFreshGrantEvent(
        event.data,
        deps.stripe,
        now,
        deps.catalogue,
        deps.pauseWaivers,
        deps.readConfirmation,
      );
      assertBinding(fresh);
      if (
        fresh.customerIds().some((id) => !customers.includes(id)) ||
        accessSubjects(fresh, event.data).some((sub) => {
          const customer = fresh.customerForSubscription(sub.stripeSubscriptionId);
          return customer !== null && !accessCustomers.includes(customer);
        })
      )
        throw new Error("Fresh customer identity changed while locking; retry");
      const outcomes: GrantOutcome[] = [];
      await mapInOrder(fresh.record.subscriptions, async (sub) => {
        const id = sub.stripeSubscriptionId;
        const prepared = periods.get(id);
        if (!prepared) throw new Error("Fresh subject missing from preflight; retry");
        const sources = mapping.get(id);
        if (!sources) throw new Error("Grant subjects changed while acquiring locks; retry");
        const source = sources[0];
        if (!source || sources.length !== 1) {
          outcomes.push({
            subscriptionId: id,
            reason: sources.length ? "map_ambiguous" : "map_missing",
          });
          return;
        }
        const rows = grants.get(source) ?? [];
        if (!rows.length) {
          outcomes.push({ subscriptionId: id, reason: "no_grant_found" });
          return;
        }
        const roster = sourceRoster(rows, sub, prepared.evidence);
        const decide = (row: GrantBoundary, paid: PaidEvidence, period = prepared.evidence) =>
          decideGrantBoundary({
            eventType: event.data.type,
            subscription: sub,
            grant: row,
            evidence: paid,
            endedAt: fresh.endedAt(id),
            now: Math.floor(now / 1000),
            roster: sourceRoster(rows, sub, period),
          });
        const probe: PaidEvidence = { kind: "refused", reason: "not_extension_event" };
        const candidates = extensionCandidates(rows);
        const couldExtend = candidates.some(
          (row) => decide(row, probe).reason === "paid_evidence_missing",
        );
        const needsEvidence =
          couldExtend ||
          (sub.status === "past_due" &&
            !event.data.type.startsWith("charge.") &&
            rows.some((row) => !row.deleted));
        const evidence: PaidEvidence = needsEvidence
          ? await fresh.paidEvidence(id, sub.currentPeriodEnd)
          : probe;
        const needsPeriod = candidates.some(
          (row) => decide(row, evidence, missingLineage).reason === "team_period_lineage_missing",
        );
        if (needsPeriod && (!prepared.needed || prepared.start !== fresh.currentPeriodStart(id)))
          throw new Error("Grant roster or billing period changed after preflight; retry");
        const duplicates = beneficiaryCounts(rows);
        // Some seats are left behind only because their holder isn't the owner. An import can
        // make somebody the owner while this event waits for the grant locks, and the
        // membership in this transaction's snapshot is then out of date. So those are read
        // once more. Only a yes counts: anything else leaves the snapshot's answer.
        const ownerWouldPass = candidates.filter(
          (row) =>
            decide(row, evidence).action === "skip" &&
            decide({ ...row, payerEvidence: "owner" }, evidence).action === "update",
        );
        const newOwners = ownerWouldPass.length
          ? await transaction.latestOwners(ownerWouldPass)
          : new Set<string>();
        await mapInOrder(rows, async (row) => {
          if (
            !row.deleted &&
            (duplicates.get(row.beneficiary) ?? 0) > 1 &&
            !terminalGrantEvent(event.data.type, sub.status) &&
            !(evidence.kind === "retries_exhausted" && sub.status === "past_due")
          ) {
            outcomes.push({
              subscriptionId: id,
              grantId: row.id,
              reason: "grant_ambiguous",
              before: row.expiresAt,
              after: row.expiresAt,
            });
            return;
          }
          const before = row.expiresAt;
          const payerEvidence = newOwners.has(row.id) ? "owner" : (row.payerEvidence ?? "unknown");
          const decision = decide({ ...row, payerEvidence }, evidence);
          if (decision.action === "update") await transaction.update(row, decision.expiresAt);
          outcomes.push({
            subscriptionId: id,
            grantId: row.id,
            reason:
              decision.action === "update" &&
              decision.reason === "paid_extension" &&
              evidence.kind !== "refused"
                ? extensionReasons[evidence.kind]
                : decision.reason,
            before,
            payerEvidence,
            organizationGrant: row.organizationGrant,
            sourceSeats: sub.seats,
            ...(roster.period.kind === "proved"
              ? {
                  previousPeriodStart: roster.period.previousPeriodStart,
                  rosterSource: "cb_live_grants" as const,
                }
              : {}),
            ...(evidence.kind === "pause_waiver"
              ? { waiverManifestSha256: evidence.manifestSha256 }
              : {}),
            after: decision.action === "update" ? decision.expiresAt : row.expiresAt,
            ...(evidence.kind !== "refused"
              ? {
                  evidenceInvoiceId: evidence.invoiceId,
                  evidenceKind: evidenceKinds[evidence.kind],
                  invoiceStatus: evidence.invoiceStatus,
                  ...(evidence.kind === "retries_exhausted"
                    ? { invoiceLinePeriodStart: evidence.periodStart }
                    : {}),
                  ...(evidence.kind === "renewal_in_progress"
                    ? {
                        nextPaymentAttempt: evidence.nextPaymentAttempt,
                        extensionLimit: evidence.extensionLimit,
                        ...(evidence.confirmationRequestedAt === undefined
                          ? {}
                          : { confirmationRequestedAt: evidence.confirmationRequestedAt }),
                      }
                    : {}),
                }
              : {
                  evidenceReason: evidence.reason,
                  ...("invoiceStatus" in evidence ? { invoiceStatus: evidence.invoiceStatus } : {}),
                }),
          });
        });
      });
      return {
        eventId: event.data.id,
        observedAt: now,
        projectionReason: fresh.record.reason,
        terminalZeroSeatSubscriptions: fresh.record.subscriptions
          .filter((sub) => sub.seats === 0 && terminalGrantEvent(event.data.type, sub.status))
          .map((sub) => sub.stripeSubscriptionId),
        outcomes,
        quantityChangedSubscriptions: quantityChanged(event.data)
          ? fresh.record.subscriptions
              .filter((sub) => sub.stripeSubscriptionId === event.data.data.object.id)
              .map((sub) => sub.stripeSubscriptionId)
          : [],
        skippedSubscriptions: fresh.record.skippedSubscriptions,
        ownershipSkips: fresh.record.reason === "not-rails-owner" ? 1 : 0,
        tenantMetadataConflicts: fresh.record.tenantMetadataConflicts,
        unresolvedDeletedCustomers: fresh.record.unresolvedDeletedCustomers,
        ...(fresh.paidAfterEnd() ? { paidAfterEnd: true } : {}),
      };
    },
    async (read) => {
      preflight = await projectFreshGrantEvent(
        event.data,
        deps.stripe,
        now,
        deps.catalogue,
        deps.pauseWaivers,
        deps.readConfirmation,
      );
      const snapshot = preflight;
      // Avoid paid/lineage reads for known erased financial identities. This is
      // only an optimization: the authoritative check takes locks in work().
      assertBinding(snapshot);
      const accessCustomers = accessSubjects(snapshot, event.data).flatMap((sub) => {
        const customer = snapshot.customerForSubscription(sub.stripeSubscriptionId);
        return customer ? [customer] : [];
      });
      if (
        (!deps.erasureSupportKey && accessSubjects(snapshot, event.data).length) ||
        (await read.sentinelCustomers(accessCustomers)).length
      ) {
        preparation = "identity_only";
        return;
      }
      const sources = new Map<string, string[]>();
      await mapInOrder(snapshot.record.subscriptions, async (sub) => {
        sources.set(sub.stripeSubscriptionId, await read.mappings(sub.stripeSubscriptionId));
      });
      const previews = await read.readGrants(
        [...sources.values()].filter((ids) => ids.length === 1).flat(),
      );
      await mapInOrder(snapshot.record.subscriptions, async (sub) => {
        const id = sub.stripeSubscriptionId,
          start = snapshot.currentPeriodStart(id);
        const ids = sources.get(id) ?? [],
          rows = ids.length === 1 ? (previews.get(ids[0] ?? "") ?? []) : [];
        const decide = (row: GrantBoundary, evidence: PaidEvidence) =>
          decideGrantBoundary({
            eventType: event.data.type,
            subscription: sub,
            grant: row,
            evidence,
            endedAt: snapshot.endedAt(id),
            now: Math.floor(now / 1000),
            roster: sourceRoster(rows, sub, missingLineage),
          });
        // An optimistic paid probe asks policy only whether age lineage could
        // matter. It is never used for an update or recorded as payment proof.
        const candidates = extensionCandidates(rows);
        const potential = candidates.some(
          (row) =>
            decide(row, { kind: "paid", invoiceId: "eligibility_probe", invoiceStatus: "paid" })
              .reason === "team_period_lineage_missing",
        );
        const payment = potential
          ? await snapshot.paidEvidence(id, sub.currentPeriodEnd)
          : undefined;
        const needed =
          payment !== undefined &&
          candidates.some((row) => decide(row, payment).reason === "team_period_lineage_missing");
        const evidence =
          needed && start !== null && deps.readTeamPeriod
            ? await deps.readTeamPeriod(id, start)
            : missingLineage;
        periods.set(id, { start, needed, evidence });
      });
      preparation = "ready";
    },
    resolution,
  );
  // Once per event: a repeat is a duplicate, and a parked event that is resolved later
  // already raised it the first time.
  if (result.status === "complete" && result.receipt.paidAfterEnd && !resolution)
    reportSubscriptionAlert("payment-after-end", {
      invoice: logFingerprint(event.data.data.object.id),
    });
  const parked = result.status === "complete" ? result.receipt.parked : result.parked;
  if (parked) {
    console.error(JSON.stringify({ ...parked, stripeEventId: event.data.id }));
    deps.log({
      name:
        result.status === "duplicate"
          ? "subscription.grants.parked_duplicate"
          : "subscription.grants.parked",
      counts: {
        parked: result.status === "complete" ? 1 : 0,
        parked_duplicate: result.status === "duplicate" ? 1 : 0,
      },
    });
  } else if (result.status === "complete") {
    const counts: Record<string, number> = {
      parked: 0,
      not_subscription: result.receipt.projectionReason === "not-subscription" ? 1 : 0,
      terminal_zero_seats: result.receipt.terminalZeroSeatSubscriptions.length,
      quantity_changed: result.receipt.quantityChangedSubscriptions?.length ?? 0,
      payer_evidence_unknown: result.receipt.outcomes.filter(
        (outcome) =>
          !outcome.organizationGrant &&
          outcome.grantId &&
          outcome.reason !== "deleted_grant" &&
          outcome.payerEvidence === "unknown",
      ).length,
      payment_state_unclear: result.receipt.outcomes.filter(
        (outcome) => outcome.evidenceReason === "payment_state_unclear",
      ).length,
      tenant_skipped: result.receipt.skippedSubscriptions,
      ownership_skipped: result.receipt.ownershipSkips,
      tenant_metadata_conflict: result.receipt.tenantMetadataConflicts,
      deleted_customer_unresolved: result.receipt.unresolvedDeletedCustomers,
    };
    for (const outcome of result.receipt.outcomes)
      counts[outcome.reason] = (counts[outcome.reason] ?? 0) + 1;
    deps.log({ name: "subscription.grants.complete", counts });
  }
  return result;
}

/** Cutover wiring seam. Same signature verifier as shadow, before any client.
 * Default off allocates nothing; this module does not change shadow delivery.
 */
export async function handleGrantRequest(
  request: Request,
  secret: string | undefined,
  configure: () => GrantDependencies,
  now = Date.now(),
  enabled = grantWriterEnabled(),
) {
  if (!enabled)
    return Response.json({ received: false, error: "grant-writer-disabled" }, { status: 503 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (!secret) return Response.json({ received: false }, { status: 503 });
  const body = await request.text();
  if (
    !verifyShadowSignature(
      body,
      request.headers.get("stripe-signature") ?? "",
      secret,
      Math.floor(now / 1000),
    )
  )
    return Response.json({ received: false }, { status: 400 });
  let event: unknown;
  try {
    event = JSON.parse(body);
  } catch {
    return Response.json({ received: false }, { status: 400 });
  }
  try {
    const result = await dispatchGrantEvent(event, configure(), now);
    const parked =
      result.status === "complete"
        ? result.receipt.parked
        : result.status === "duplicate"
          ? result.parked
          : undefined;
    // Intentional 2xx ONLY after durable typed parking: Stripe must not retry
    // forever and disable delivery for unrelated customers.
    return Response.json({
      received: true,
      status: parked ? "parked" : result.status,
      ...(parked ? { code: parked.code, retryable: false } : {}),
    });
  } catch (error) {
    if (error instanceof GrantSchemaMissing) reportGrantWriterAlarm("grant_schema_missing");
    if (error instanceof GrantStoreUnavailable) reportGrantWriterAlarm("grant_store_unavailable");
    console.error(
      JSON.stringify({
        name: "subscription.grants.error",
        reason:
          error instanceof GrantSchemaMissing
            ? "grant_schema_missing"
            : error instanceof GrantStoreUnavailable
              ? "grant_store_unavailable"
              : "processing_failed",
        count: 1,
      }),
    );
    return Response.json({ received: false }, { status: 503 });
  }
}
