import type { TeamReview } from "../../subscriptions/team-pricing";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const cadence = { monthly: "month", quarterly: "3 months", annual: "year" };

export function TeamTotal({ review }: { review: TeamReview }) {
  return (
    <div aria-live="polite" className="grid gap-1">
      <p>
        {review.quantity} seats including yours at {money.format(review.unitCents / 100)} each
      </p>
      <p className="text-2xl font-black tabular-nums">
        US{money.format(review.totalCents / 100)} every {cadence[review.interval]}
      </p>
      <p className="text-sm">Renews automatically. Only team volume pricing applies.</p>
    </div>
  );
}

export function TeamFields({ review }: { review: TeamReview }) {
  return (
    <>
      <input type="hidden" name="checkout" value="team" />
      <input type="hidden" name="plan" value={review.interval} />
      <input type="hidden" name="quantity" value={review.quantity} />
      <input type="hidden" name="quotedCents" value={review.totalCents} />
      <input type="hidden" name="orderKey" value={review.orderKey} />
    </>
  );
}
