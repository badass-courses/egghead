/** The one Stripe event a receipt is for. Rails mails on the same one. */
export const RECEIPT_SIGNAL = "invoice.payment_succeeded";

const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** Epoch seconds of `2027-01-05T16:00:00Z`; null for anything else. */
function moment(value: string) {
  if (!MOMENT.test(value)) return null;
  const at = Date.parse(value);
  // Date.parse can turn a day that doesn't exist into the next one.
  return Number.isFinite(at) && new Date(at).toISOString() === value.replace("Z", ".000Z")
    ? at / 1000
    : null;
}

/** Who sends the receipt for a plan Rails still bills, for a payment whose Stripe event was
 * created at `created` (epoch seconds). Rails gets the same time from Stripe and reads the
 * same two settings by the same rules, so every receipt has one sender, however late or
 * often the event arrives:
 * - Nothing set: Rails sends.
 * - A first moment: we send from then on, up to the second one if there is one.
 * - Anything else (a moment nobody can read, only the second one, or the second not after
 *   the first): Rails sends, we don't, and we raise an alarm. Never "nobody sends". */
export function oldPlanReceiptSender(
  created: number,
  env: Record<string, string | undefined> = process.env,
): "rails" | "web" | "unreadable" {
  const from = env["EGGHEAD_RECEIPT_OLD_PLANS_FROM"];
  const until = env["EGGHEAD_RECEIPT_OLD_PLANS_UNTIL"];
  if (!from && !until) return "rails";
  const start = moment(from ?? "");
  const end = until ? moment(until) : Number.POSITIVE_INFINITY;
  if (start === null || end === null || end <= start) return "unreadable";
  return created >= start && created < end ? "web" : "rails";
}
