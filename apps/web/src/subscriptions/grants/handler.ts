import { shadowEventSchema } from "../shadow/projection";
import { verifyShadowSignature } from "../shadow/handler";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { TenantCatalogue } from "../shadow/tenant";
import {
  decideGrantBoundary,
  grantWriterEnabled,
  terminalGrantEvent,
  type GrantBoundary,
} from "./policy";
import { projectFreshGrantEvent, type PaidEvidence } from "./projection";
import { mapInOrder } from "./in-order";
import type { GrantOutcome, GrantReceipt, GrantStore } from "./store";
import type { PauseWaiverPolicy } from "./pause-waivers";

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

export interface GrantDependencies {
  stripe: ShadowStripeReader;
  store: GrantStore;
  catalogue?: TenantCatalogue;
  pauseWaivers?: PauseWaiverPolicy;
  log: (summary: { name: "subscription.grants.complete"; counts: Record<string, number> }) => void;
}

/** Internal dispatcher for signature-verified delivery or explicit offline replay.
 * No HTTP caller can supply observations or bypass fresh reads through this API.
 */
export async function dispatchGrantEvent(raw: unknown, deps: GrantDependencies, now = Date.now()) {
  const event = shadowEventSchema.safeParse(raw);
  if (!event.success) return { status: "ignored" as const };
  const result = await deps.store.process(
    event.data.id,
    async (transaction): Promise<GrantReceipt> => {
      const first = await projectFreshGrantEvent(
        event.data,
        deps.stripe,
        now,
        deps.catalogue,
        deps.pauseWaivers,
      );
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
        const team =
          sub.roster === "unknown" ||
          rows.some((row) => row.teamBilling) ||
          rows.filter((row) => !row.organizationGrant && !row.deleted).length > 1;
        const effective = team ? { ...sub, roster: "unknown" as const } : sub;
        const beneficiaries = new Map<string, number>();
        for (const row of rows)
          if (!row.deleted)
            beneficiaries.set(row.beneficiary, (beneficiaries.get(row.beneficiary) ?? 0) + 1);
        const decide = (row: GrantBoundary, evidence: PaidEvidence) =>
          decideGrantBoundary({
            eventType: event.data.type,
            subscription: effective,
            grant: row,
            evidence,
            endedAt: fresh.endedAt(id),
            now: Math.floor(now / 1000),
          });
        const probe: PaidEvidence = { kind: "refused", reason: "not_extension_event" };
        // Exhaustion must be inspected even when a prior collection extension
        // already reached the period end, or rows are ambiguous/team/zero-seat.
        const needsEvidence =
          (sub.status === "past_due" &&
            !event.data.type.startsWith("charge.") &&
            rows.some((row) => !row.deleted)) ||
          rows.some(
            (row) =>
              (beneficiaries.get(row.beneficiary) ?? 0) <= 1 &&
              decide(row, probe).reason === "paid_evidence_missing",
          );
        const evidence: PaidEvidence = needsEvidence
          ? await fresh.paidEvidence(id, sub.currentPeriodEnd)
          : { kind: "refused", reason: "not_extension_event" };
        await mapInOrder(rows, async (row) => {
          if (
            (beneficiaries.get(row.beneficiary) ?? 0) > 1 &&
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
        skippedSubscriptions: fresh.record.skippedSubscriptions,
        ownershipSkips: fresh.record.reason === "not-rails-owner" ? 1 : 0,
        tenantMetadataConflicts: fresh.record.tenantMetadataConflicts,
        unresolvedDeletedCustomers: fresh.record.unresolvedDeletedCustomers,
      };
    },
  );
  if (result.status === "complete") {
    const counts: Record<string, number> = {
      not_subscription: result.receipt.projectionReason === "not-subscription" ? 1 : 0,
      terminal_zero_seats: result.receipt.terminalZeroSeatSubscriptions.length,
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
