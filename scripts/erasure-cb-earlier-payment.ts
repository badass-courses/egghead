import { date } from "./erasure-cb-date";
import type { RailsFacts, Row, StripeEvidence } from "./erasure-cb-model";
import { NATIVE_REQUEST_AUTHORITY } from "./erasure-cb-native-request";
import { jsonObject } from "./erasure-cb-preaxiom";

const YEAR = 365 * 86400000;
/** As far back as a payment holds somebody. */
export const isWithinAYear = (at: number | null, asOf: number): boolean =>
  at !== null && at >= asOf - YEAR;

/** What it was: a plan, one thing bought for good, a gift they got, or it isn't clear. */
export type PaymentKind = "plan" | "bought" | "gift" | "unknown";
/** One payment from before the deletion, as Stripe has it. */
export type EarlierCharge = {
  id: string;
  at: number;
  kind: PaymentKind;
  amountRefunded: number | null;
};
export type EarlierPayment = {
  deletedAt: string;
  deletionSource: string;
  lastPaymentAt: string;
  kinds: PaymentKind[];
  /** Every earlier charge with what was refunded of it. In the commitment, not in the receipt. */
  charges: { id: string; amountRefunded: number | null }[];
};
export type OlderPurchase = { at: string; kind: PaymentKind; from: "new-site" | "rails" };

/**
 * People the rule below can be about, so whose open disputes are read. The rules
 * for a missing date and a CourseBuilder-native request have their own answer to
 * payments and stay as they are. So does the one for a newer Rails account, if
 * anybody ever used that: then they came back, and may still count on what they paid.
 */
export const canHaveEarlierPayment = (rails: RailsFacts | undefined): boolean =>
  date(rails?.erasureAt) !== null &&
  (rails?.newerRailsAccounts ?? []).every((account) => account.neverUsed === true) &&
  rails?.authoritySource !== NATIVE_REQUEST_AUTHORITY;

const ENDED = new Set<unknown>(["canceled", "incomplete_expired"]);
/** A second status in the JSON has to say the same. */
const hasEnded = (row: Row): boolean => {
  if (!ENDED.has(row["status"])) return false;
  if (row["fields"] === null || row["fields"] === undefined) return true;
  const fields = jsonObject(row["fields"]);
  return fields !== null && (!Object.hasOwn(fields, "status") || ENDED.has(fields["status"]));
};
const purchaseKind = (purchase: Row, charges: readonly Row[]): PaymentKind => {
  const charge = charges.find((row) => row["id"] === purchase["merchantChargeId"]);
  if (!charge) return "unknown";
  return charge["merchantSubscriptionId"] ? "plan" : "bought";
};
const railsKind = (purchase: RailsFacts["purchases"][number]): PaymentKind =>
  purchase.selfInitiated === true
    ? "bought"
    : purchase.selfInitiated === false
      ? "gift"
      : "unknown";

/**
 * Somebody whose only money is from before their deletion. The payment then no
 * longer keeps them in `paid`. Each condition has to be shown; if one can't be,
 * the answer is null and they stay `paid`:
 *
 * - the deletion has its own date;
 * - no plan is live at Stripe, in Rails or here;
 * - open disputes were read, and there is none;
 * - nothing was paid or bought since the deletion, and no money is on its way. A
 *   payment without a date counts as after it;
 * - Stripe showed the charge for every purchase we know of. If one is missing, we
 *   may be looking at another customer than the one who paid;
 * - Stripe's answer is complete.
 */
export function earlierPaymentOnly(input: {
  erasedAt: number | null;
  asOf: number;
  rails: RailsFacts | undefined;
  stripe: ReturnType<StripeEvidence["get"]>;
  purchases: readonly Row[];
  charges: readonly Row[];
  subscriptions: readonly Row[];
}): EarlierPayment | null {
  const { erasedAt, asOf, rails, stripe, purchases, charges, subscriptions } = input;
  if (erasedAt === null || !rails || !canHaveEarlierPayment(rails)) return null;
  if (
    !stripe ||
    stripe.live !== 0 ||
    rails.subscriptions.some((subscription) => subscription.live) ||
    !subscriptions.every(hasEnded)
  )
    return null;
  if (stripe.openDisputes !== 0) return null;
  const isEarlier = (value: Row[string] | undefined) => {
    const at = date(value);
    return at !== null && at < erasedAt;
  };
  if (
    stripe.paidSinceErasure !== false ||
    stripe.moneyInFlight !== false ||
    !(stripe.earlierCharges ?? []).every((charge) => charge.at + 1000 <= erasedAt) ||
    ![...purchases, ...charges].every((row) => isEarlier(row["createdAt"])) ||
    !rails.purchases.every((purchase) => isEarlier(purchase.createdAt))
  )
    return null;
  if (stripe.complete !== true || stripe.coverageGaps?.length) return null;

  const atStripe = stripe.earlierCharges ?? [];
  const shown = new Set<unknown>(atStripe.map((charge) => charge.id));
  const chargeIds = [
    ...purchases
      .filter((row) => row["status"] !== "Refunded" && isWithinAYear(date(row["createdAt"]), asOf))
      .map(
        (row) => charges.find((charge) => charge["id"] === row["merchantChargeId"])?.["identifier"],
      ),
    ...rails.purchases
      .filter((purchase) => purchase.unrefunded && isWithinAYear(date(purchase.createdAt), asOf))
      .map((purchase) => purchase.chargeId),
  ];
  if (!chargeIds.every((id) => shown.has(id))) return null;
  const payments = atStripe.filter((charge) => isWithinAYear(charge.at, asOf));
  if (!payments.length) return null;
  return {
    deletedAt: new Date(erasedAt).toISOString(),
    // Only evidence from an older exporter has a date without its source.
    deletionSource: rails.authoritySource ?? "unknown",
    lastPaymentAt: new Date(Math.max(...payments.map((payment) => payment.at))).toISOString(),
    kinds: [...new Set(payments.map((payment) => payment.kind))].toSorted(),
    charges: atStripe
      .map(({ id, amountRefunded }) => ({ id, amountRefunded }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * Purchases more than a year old that weren't refunded. They have never held
 * anybody and don't now: this only shows them to whoever reads the receipt. The
 * pass doesn't ask Stripe about payments that old, so the list isn't complete.
 */
export function olderPurchases(input: {
  asOf: number;
  rails: RailsFacts | undefined;
  purchases: readonly Row[];
  charges: readonly Row[];
}): OlderPurchase[] {
  const { asOf, rails, purchases, charges } = input;
  const older = (value: Row[string] | undefined) => {
    const at = date(value);
    return at !== null && !isWithinAYear(at, asOf) ? new Date(at).toISOString() : null;
  };
  return [
    ...purchases.flatMap((row) => {
      const at = row["status"] === "Refunded" ? null : older(row["createdAt"]);
      return at ? [{ at, kind: purchaseKind(row, charges), from: "new-site" as const }] : [];
    }),
    ...(rails?.purchases ?? []).flatMap((purchase) => {
      const at = purchase.unrefunded ? older(purchase.createdAt) : null;
      return at ? [{ at, kind: railsKind(purchase), from: "rails" as const }] : [];
    }),
  ].toSorted((a, b) => a.at.localeCompare(b.at) || a.from.localeCompare(b.from));
}
