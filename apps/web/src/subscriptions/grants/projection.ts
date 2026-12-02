import { z } from "zod";
import { projectShadowEvent, type ShadowEvent } from "../shadow/projection";
import type { ShadowStripeReader } from "../shadow/stripe-reader";
import type { TenantCatalogue } from "../shadow/tenant";
import type { PauseWaiverPolicy } from "./pause-waivers";

const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const referenceId = (value: z.infer<typeof reference>) =>
  typeof value === "string" ? value : value?.id;
const details = z.object({
  id: z.string(),
  status: z.string(),
  ended_at: z.number().int().nonnegative().nullish(),
  latest_invoice: reference,
});
const invoice = z.object({
  id: z.string(),
  paid: z.boolean(),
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
        period: z.object({ end: z.number().int().positive() }),
      }),
    ),
  }),
});

export type PaidEvidence =
  | { kind: "paid"; invoiceId: string }
  | { kind: "pause_waiver"; invoiceId: string; manifestSha256: string }
  | {
      kind: "refused";
      reason:
        | "not_extension_event"
        | "period_missing"
        | "latest_invoice_missing"
        | "invoice_not_latest"
        | "invoice_not_paid"
        | "invoice_subscription_mismatch"
        | "paid_line_does_not_cover_period"
        | "status_ineligible";
      invoiceStatus?: z.infer<typeof invoice>["status"];
    };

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
) {
  const subscriptions = new Map<string, z.infer<typeof details>>();
  function remember(raw: unknown) {
    const parsed = details.parse(raw);
    subscriptions.set(parsed.id, parsed);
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
    endedAt: (id: string) => subscriptions.get(id)?.ended_at ?? null,
    paidEvidence: async (id: string, periodEnd: number | null): Promise<PaidEvidence> => {
      if (event.type.startsWith("charge."))
        return { kind: "refused", reason: "not_extension_event" };
      if (periodEnd === null) return { kind: "refused", reason: "period_missing" };
      const latest = referenceId(subscriptions.get(id)?.latest_invoice);
      if (!latest) return { kind: "refused", reason: "latest_invoice_missing" };
      // A previous paid invoice cannot establish payment for a later period.
      if (event.type.startsWith("invoice.") && event.data.object.id !== latest)
        return { kind: "refused", reason: "invoice_not_latest" };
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
          invoiceId: latest,
          manifestSha256: pauseWaivers.manifestSha256,
        };
      if (!current.paid || current.status !== "paid")
        return { kind: "refused", reason: "invoice_not_paid", invoiceStatus: current.status };
      if (linked !== id) return { kind: "refused", reason: "invoice_subscription_mismatch" };
      if (lineEnd < periodEnd)
        return { kind: "refused", reason: "paid_line_does_not_cover_period" };
      return { kind: "paid", invoiceId: latest };
    },
  };
}
