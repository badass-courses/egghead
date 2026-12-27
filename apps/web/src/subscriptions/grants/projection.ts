import { z } from "zod";
import { projectShadowEvent, type ShadowEvent } from "../shadow/projection";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import type { PauseWaiverPolicy } from "./pause-waivers";
import { getGrantPeriodStart } from "./provider-period";
import { paidAfterEnd } from "./payment-after-end";
import { CONFIRMATION_WINDOW_SECONDS, type ConfirmationReader } from "./confirmation";

const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const referenceId = (value: z.infer<typeof reference>) =>
  typeof value === "string" ? value : value?.id;
const details = z.object({
  id: z.string(),
  status: z.string(),
  ended_at: z.number().int().nonnegative().nullish(),
  current_period_start: z.number().int().nonnegative().nullish(),
  latest_invoice: reference,
  customer: reference,
  pause_collection: z.object({ behavior: z.string() }).nullable().optional(),
});
const invoice = z.object({
  id: z.string(),
  paid: z.boolean(),
  auto_advance: z.boolean().optional(),
  created: z.number().int().nonnegative().optional(),
  next_payment_attempt: z.number().int().nonnegative().nullable().optional(),
  payment_intent: reference,
  status: z.enum(["draft", "open", "paid", "uncollectible", "void"]).nullable(),
  subscription: reference,
  parent: z
    .object({ subscription_details: z.object({ subscription: reference }).nullish() })
    .nullish(),
  lines: z.object({
    data: z.array(
      z.object({
        type: z.string(),
        subscription: reference,
        period: z.object({
          start: z.number().int().nonnegative(),
          end: z.number().int().positive(),
        }),
      }),
    ),
  }),
});

export type PaidEvidence =
  | { kind: "paid"; invoiceId: string; invoiceStatus: "paid" }
  | {
      kind: "renewal_in_progress";
      invoiceId: string;
      invoiceStatus: "draft" | "open";
      nextPaymentAttempt: number | null;
      extensionLimit: number;
      /** When the bank's confirmation was asked for, if that is what Stripe waits for. */
      confirmationRequestedAt?: number;
    }
  | { kind: "retries_exhausted"; invoiceId: string; invoiceStatus: "open"; periodStart: number }
  | { kind: "pause_waiver"; invoiceId: string; manifestSha256: string; invoiceStatus: "void" }
  | {
      kind: "refused";
      reason:
        | "not_extension_event"
        | "period_missing"
        | "latest_invoice_missing"
        | "invoice_not_paid"
        | "renewal_not_collecting"
        | "payment_state_unclear"
        | "invoice_subscription_mismatch"
        | "paid_line_does_not_cover_period"
        | "status_ineligible";
      invoiceStatus?: z.infer<typeof invoice>["status"];
    };

/** How long an unclear payment is worth another delivery before the grant is left alone. */
export const UNCLEAR_PAYMENT_RETRY_SECONDS = 86400;

/** Preserve shadow's tenant/ownership/access projection. Unlike observation-only
 * shadow, the writer re-fetches even subscription deletion payloads from Stripe.
 * Capture only the fields needed for ending and matching current paid evidence.
 */
export async function projectFreshGrantEvent(
  event: ShadowEvent,
  stripe: ShadowStripeReader,
  observedAt: number,
  catalogue?: TenantCatalogue,
  pauseWaivers?: PauseWaiverPolicy,
  readConfirmation?: ConfirmationReader,
) {
  const subscriptions = new Map<string, z.infer<typeof details>>();
  const periodStarts = new Map<string, number | null>();
  function remember(raw: unknown) {
    const parsed = details.parse(raw);
    subscriptions.set(parsed.id, parsed);
    periodStarts.set(parsed.id, getGrantPeriodStart(raw));
    return raw;
  }
  const reader: ShadowStripeReader = {
    retrieve: async (resource, id) => {
      const raw = await stripe.retrieve(resource, id);
      if (resource !== "subscriptions") return raw;
      if (details.parse(raw).id !== id) throw new Error("Fresh subscription identity mismatch");
      return remember(raw);
    },
    subscriptions: async (customer) => (await stripe.subscriptions(customer)).map(remember),
    events: stripe.events.bind(stripe),
  };
  const input =
    event.type === "customer.subscription.deleted"
      ? {
          ...event,
          data: {
            ...event.data,
            object: z
              .object({ id: z.string() })
              .passthrough()
              .parse(await reader.retrieve("subscriptions", event.data.object.id)),
          },
        }
      : event;
  const record = await projectShadowEvent(input, reader, observedAt, catalogue);
  return {
    record,
    customerForSubscription: (id: string) => referenceId(subscriptions.get(id)?.customer) ?? null,
    // Includes freshly resolved subjects skipped by tenant/ownership projection.
    resolvedCustomerIds: () =>
      [
        ...new Set(
          [...subscriptions.values()].flatMap((sub) => {
            const customer = referenceId(sub.customer);
            return customer ? [customer] : [];
          }),
        ),
      ].toSorted(),
    customerIds: () =>
      [
        ...new Set(
          record.subscriptions.flatMap((sub) => {
            const customer = referenceId(subscriptions.get(sub.stripeSubscriptionId)?.customer);
            return customer ? [customer] : [];
          }),
        ),
      ].toSorted(),
    endedAt: (id: string) => subscriptions.get(id)?.ended_at ?? null,
    /** For every egghead plan, whoever owns the customer. An invoice names one plan. */
    paidAfterEnd: () =>
      (record.reason === "rails-owner" || record.reason === "not-rails-owner") &&
      [...subscriptions.values()].some((sub) => paidAfterEnd(event, sub.ended_at ?? null)),
    currentPeriodStart: (id: string) => periodStarts.get(id) ?? null,
    paidEvidence: async (id: string, periodEnd: number | null): Promise<PaidEvidence> => {
      if (event.type.startsWith("charge."))
        return { kind: "refused", reason: "not_extension_event" };
      if (periodEnd === null) return { kind: "refused", reason: "period_missing" };
      const latest = referenceId(subscriptions.get(id)?.latest_invoice);
      if (!latest) return { kind: "refused", reason: "latest_invoice_missing" };
      // Event payload order is not evidence. Inspect the freshly fetched
      // current invoice even when this delivery concerns an older invoice.
      // Unknown provider shape is retryable, never a completed refusal that
      // permanently loses a valid renewal event after an API-shape change.
      const current = invoice.parse(await stripe.retrieve("invoices", latest));
      if (current.id !== latest) throw new Error("Fresh invoice identity mismatch");
      const linked =
        referenceId(current.subscription) ??
        referenceId(current.parent?.subscription_details?.subscription);
      const matchingLines = current.lines.data.filter(
        (line) => line.type === "subscription" && referenceId(line.subscription) === id,
      );
      const lineEnd = matchingLines.length
        ? Math.max(...matchingLines.map((line) => line.period.end))
        : 0;
      if (
        current.status === "void" &&
        !current.paid &&
        linked === id &&
        pauseWaivers?.allows({
          invoiceId: current.id,
          subscriptionId: id,
          subscriptionStatus: subscriptions.get(id)?.status ?? "",
          invoiceStatus: current.status,
          periodEnd,
          invoiceLinePeriodEnd: lineEnd,
        })
      )
        return {
          kind: "pause_waiver",
          invoiceStatus: "void",
          invoiceId: latest,
          manifestSha256: pauseWaivers.manifestSha256,
        };
      if (
        !["draft", "open", "paid"].includes(current.status ?? "") ||
        (current.status === "paid" && !current.paid)
      )
        return { kind: "refused", reason: "invoice_not_paid", invoiceStatus: current.status };
      if (linked !== id) return { kind: "refused", reason: "invoice_subscription_mismatch" };
      if (lineEnd < periodEnd)
        return { kind: "refused", reason: "paid_line_does_not_cover_period" };
      if (current.status === "open" && current.next_payment_attempt === undefined)
        throw new Error("Fresh invoice retry state missing");
      if (current.status === "open" && current.next_payment_attempt === null) {
        // No next attempt can also mean that the bank waits for the member. Never guess:
        // without a reader this event is retried instead of closing access.
        if (!readConfirmation) throw new Error("Payment confirmation reader missing");
        if (current.payment_intent === undefined)
          throw new Error("Fresh invoice payment reference missing");
        const now = Math.floor(observedAt / 1000);
        const confirmation = await readConfirmation(
          {
            id: latest,
            paymentIntentId: referenceId(current.payment_intent) ?? null,
            ...(event.type === "invoice.payment_failed" && event.data.object.id === latest
              ? { failedAt: event.created }
              : {}),
          },
          now,
        );
        if (confirmation.kind === "requested")
          return {
            kind: "renewal_in_progress",
            invoiceId: latest,
            invoiceStatus: "open",
            nextPaymentAttempt: null,
            confirmationRequestedAt: confirmation.requestedAt,
            extensionLimit: Math.min(
              periodEnd,
              confirmation.requestedAt + CONFIRMATION_WINDOW_SECONDS,
            ),
          };
        if (confirmation.kind === "unclear") {
          if (now - event.created <= UNCLEAR_PAYMENT_RETRY_SECONDS)
            throw new Error("Payment may still wait for a confirmation; retry");
          return { kind: "refused", reason: "payment_state_unclear", invoiceStatus: "open" };
        }
        return {
          kind: "retries_exhausted",
          invoiceId: latest,
          invoiceStatus: "open",
          periodStart: Math.min(
            ...matchingLines
              .filter((line) => line.period.end >= periodEnd)
              .map((line) => line.period.start),
          ),
        };
      }
      if (current.status === "draft") {
        if (current.auto_advance !== true || subscriptions.get(id)?.pause_collection !== null)
          return { kind: "refused", reason: "renewal_not_collecting", invoiceStatus: "draft" };
        if (current.created === undefined) throw new Error("Fresh draft creation time missing");
        return {
          kind: "renewal_in_progress",
          invoiceId: latest,
          invoiceStatus: "draft",
          nextPaymentAttempt: current.next_payment_attempt ?? null,
          extensionLimit: Math.min(periodEnd, current.created + 3 * 86400),
        };
      }
      if (current.status === "open")
        return {
          kind: "renewal_in_progress",
          invoiceId: latest,
          invoiceStatus: "open",
          nextPaymentAttempt: current.next_payment_attempt ?? null,
          extensionLimit: Math.min(periodEnd, (current.next_payment_attempt ?? 0) + 86400),
        };
      return { kind: "paid", invoiceId: latest, invoiceStatus: "paid" };
    },
  };
}
