import { z } from "zod";
import { reportSubscriptionAlert } from "../alerts";

/**
 * When the bank wants the member to confirm a payment, the invoice stays open without
 * a next attempt, exactly like one whose attempts are used up. Stripe then waits 15
 * days before it cancels the plan. Access gets one day more.
 */
export const CONFIRMATION_WINDOW_SECONDS = 16 * 86400;
const MAX_PAGES = 5;
/** Stripe creates a failed charge and its request together; this allows for seconds between. */
const SAME_CHARGE_SECONDS = 60;

export type ConfirmationEvidence =
  /** The latest request for this invoice. The event's own time, so a repeat can't move it. */
  | { kind: "requested"; requestedAt: number }
  /** Stripe has no more attempts for this payment. */
  | { kind: "used_up" }
  /** This charge has no request in the list, but nothing proves that the payment is used
   * up either: the list may be behind. */
  | { kind: "unclear" };
export type ConfirmationReader = (
  invoice: {
    id: string;
    paymentIntentId: string | null;
    /** Set while handling a failed charge of this invoice: its request can't be older. */
    failedAt?: number;
  },
  now: number,
) => Promise<ConfirmationEvidence>;

const requestPageSchema = z.object({
  has_more: z.boolean(),
  data: z.array(
    z.object({
      id: z.string().min(1),
      created: z.number().int().nonnegative(),
      data: z.object({ object: z.object({ id: z.string().min(1) }) }),
    }),
  ),
});
const paymentIntentSchema = z.object({ id: z.string(), status: z.string().min(1) });

/** GET only. Asked only for an open invoice without a next attempt. */
export function createConfirmationReader(key: string, request: typeof fetch): ConfirmationReader {
  const get = async (read: "events" | "payment_intents", path: string): Promise<unknown> => {
    const response = await request(`https://api.stripe.com/v1/${path}`, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
    });
    // Waiting doesn't fix a key without the right. Stripe stops after three days of 503,
    // and the member would lose access without anybody noticing.
    if (response.status === 401 || response.status === 403)
      reportSubscriptionAlert("grant-confirmation-read-refused", { read, status: response.status });
    if (!response.ok) throw new Error("Payment confirmation Stripe read failed");
    return response.json();
  };
  /** Newest first, so the first match is the latest request. */
  const latestRequest = async (
    invoiceId: string,
    since: number,
    page = 1,
    after?: string,
  ): Promise<number | null> => {
    const query = new URLSearchParams({
      type: "invoice.payment_action_required",
      "created[gte]": String(since),
      limit: "100",
      ...(after ? { starting_after: after } : {}),
    });
    const { data, has_more } = requestPageSchema.parse(await get("events", `events?${query}`));
    const found = data.filter((event) => event.data.object.id === invoiceId);
    if (found.length) return Math.max(...found.map((event) => event.created));
    if (!has_more) return null;
    const cursor = data.at(-1)?.id;
    if (!cursor || cursor === after || page >= MAX_PAGES) {
      // The next delivery reads almost the same list: only the 16 days move with it.
      // So this can pass by itself, but rarely soon.
      reportSubscriptionAlert("grant-confirmation-unclear", { reason: "page_limit" });
      throw new Error("Payment confirmation requests could not be read to the end");
    }
    return latestRequest(invoiceId, since, page + 1, cursor);
  };
  return async (invoice, now) => {
    const requestedAt = await latestRequest(invoice.id, now - CONFIRMATION_WINDOW_SECONDS);
    const earliest = (invoice.failedAt ?? 0) - SAME_CHARGE_SECONDS;
    if (requestedAt !== null && requestedAt >= earliest) return { kind: "requested", requestedAt };
    // Without a payment to read, nothing says that it is used up.
    if (invoice.paymentIntentId === null) return { kind: "unclear" };
    const intent = paymentIntentSchema.parse(
      await get(
        "payment_intents",
        `payment_intents/${encodeURIComponent(invoice.paymentIntentId)}`,
      ),
    );
    if (intent.id !== invoice.paymentIntentId) throw new Error("Payment intent identity mismatch");
    if (!closed.has(intent.status)) return { kind: "unclear" };
    return requestedAt === null ? { kind: "used_up" } : { kind: "requested", requestedAt };
  };
}
const closed = new Set(["requires_payment_method", "canceled"]);
