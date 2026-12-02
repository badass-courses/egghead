import { z } from "zod";
import { shadowEventSchema, type ShadowEvent } from "../shadow/projection";
import { verifyShadowSignature } from "../shadow/handler";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { TenantCatalogue } from "../shadow/tenant";
import {
  decideGrantBoundary,
  grantWriterEnabled,
  terminalGrantEvent,
  type GrantBoundary,
  type GrantRoster,
} from "./policy";
import { projectFreshGrantEvent, type PaidEvidence } from "./projection";
import { mapInOrder } from "./in-order";
import type { GrantOutcome, GrantReceipt, GrantStore } from "./store";
import type { PauseWaiverPolicy } from "./pause-waivers";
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

export interface GrantDependencies {
  stripe: ShadowStripeReader;
  store: GrantStore;
  catalogue?: TenantCatalogue;
  pauseWaivers?: PauseWaiverPolicy;
  readTeamPeriod?: TeamPeriodReader;
  log: (summary: { name: "subscription.grants.complete"; counts: Record<string, number> }) => void;
}

/** Internal dispatcher for signature-verified delivery or explicit offline replay.
 * No HTTP caller can supply observations or bypass fresh reads through this API.
 */
export async function dispatchGrantEvent(raw: unknown, deps: GrantDependencies, now = Date.now()) {
  const event = shadowEventSchema.safeParse(raw);
  if (!event.success) return { status: "ignored" as const };
  let preflight: Awaited<ReturnType<typeof projectFreshGrantEvent>> | undefined;
  const periods = new Map<string, { start: number | null; evidence: TeamPeriodEvidence }>();
  const result = await deps.store.process(
    event.data.id,
    async (transaction): Promise<GrantReceipt> => {
      const first = preflight;
      if (!first) throw new Error("Grant preflight missing");
      const mapping = new Map<string, string[]>();
      await mapInOrder(first.record.subscriptions, async (sub) => {
        mapping.set(sub.stripeSubscriptionId, await transaction.mappings(sub.stripeSubscriptionId));
      });
      const grants = await transaction.lockGrants([...mapping.values()].flat());
      // Crucial ordering: serialize on existing grant rows THEN re-read Stripe.
      // Reading before waiting for locks lets an old paid worker overwrite a
      // newer cancellation. Event creation time is ownership evidence, not order.
      const fresh = await projectFreshGrantEvent(
        event.data,
        deps.stripe,
        now,
        deps.catalogue,
        deps.pauseWaivers,
      );
      const outcomes: GrantOutcome[] = [];
      await mapInOrder(fresh.record.subscriptions, async (sub) => {
        const id = sub.stripeSubscriptionId;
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
        const memberRows = rows.filter((row) => !row.organizationGrant && !row.deleted);
        const hasLiveMembers = memberRows.length > 0;
        const nonCharge = !event.data.type.startsWith("charge.");
        // Payment evidence precedes roster eligibility. Exhaustion closes every
        // live source row, even if its former extension is already a full year.
        const couldExtend =
          nonCharge &&
          ["active", "past_due"].includes(sub.status) &&
          sub.currentPeriodEnd !== null &&
          sub.currentPeriodEnd > Math.floor(now / 1000) &&
          (sub.seats > 0 || hasLiveMembers) &&
          rows.some(
            (row) =>
              !row.deleted && row.expiresAt !== null && row.expiresAt < (sub.currentPeriodEnd ?? 0),
          );
        const needsEvidence =
          couldExtend ||
          (sub.status === "past_due" && nonCharge && rows.some((row) => !row.deleted));
        const evidence: PaidEvidence = needsEvidence
          ? await fresh.paidEvidence(id, sub.currentPeriodEnd)
          : { kind: "refused", reason: "not_extension_event" };
        // Uniform CB roster: quantity and historical Rails team type cannot
        // identify the payer. Scoped imported ownership proof exempts the payer;
        // missing proof preserves old behaviour rather than denying an individual.
        const start = fresh.currentPeriodStart(id);
        const needsPeriod =
          couldExtend &&
          evidence.kind !== "refused" &&
          evidence.kind !== "retries_exhausted" &&
          memberRows.some(
            (row) =>
              row.payerEvidence === "not-owner" &&
              row.expiresAt !== null &&
              row.expiresAt < (sub.currentPeriodEnd ?? 0),
          );
        const prepared = periods.get(id);
        if (needsPeriod && prepared && prepared.start !== start)
          throw new Error("Team billing period changed after preflight; retry");
        const period: TeamPeriodEvidence = prepared?.evidence ?? {
          kind: "refused",
          reason: "team_period_lineage_missing",
        };
        const roster: GrantRoster = { hasLiveMembers, period };
        const decide = (row: GrantBoundary, paid: PaidEvidence) =>
          decideGrantBoundary({
            eventType: event.data.type,
            subscription: sub,
            grant: row,
            evidence: paid,
            endedAt: fresh.endedAt(id),
            now: Math.floor(now / 1000),
            roster,
          });
        const beneficiaryCounts = new Map<string, number>();
        for (const row of rows)
          if (!row.deleted)
            beneficiaryCounts.set(
              row.beneficiary,
              (beneficiaryCounts.get(row.beneficiary) ?? 0) + 1,
            );
        await mapInOrder(rows, async (row) => {
          if (
            !row.deleted &&
            (beneficiaryCounts.get(row.beneficiary) ?? 0) > 1 &&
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
          const decision = decide(row, evidence);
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
            payerEvidence: row.payerEvidence ?? "unknown",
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
      };
    },
    async () => {
      preflight = await projectFreshGrantEvent(
        event.data,
        deps.stripe,
        now,
        deps.catalogue,
        deps.pauseWaivers,
      );
      const snapshot = preflight;
      await mapInOrder(snapshot.record.subscriptions, async (sub) => {
        const start = snapshot.currentPeriodStart(sub.stripeSubscriptionId);
        const applicable =
          !event.data.type.startsWith("charge.") &&
          !terminalGrantEvent(event.data.type, sub.status) &&
          ["active", "past_due"].includes(sub.status);
        const evidence: TeamPeriodEvidence =
          applicable && start !== null && deps.readTeamPeriod
            ? await deps.readTeamPeriod(sub.stripeSubscriptionId, start)
            : { kind: "refused", reason: "team_period_lineage_missing" };
        periods.set(sub.stripeSubscriptionId, { start, evidence });
      });
    },
  );
  if (result.status === "complete") {
    const counts: Record<string, number> = {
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
    return Response.json({ received: true, status: result.status });
  } catch {
    console.error(
      JSON.stringify({ name: "subscription.grants.error", reason: "processing_failed", count: 1 }),
    );
    return Response.json({ received: false }, { status: 503 });
  }
}
