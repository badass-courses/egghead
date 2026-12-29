"use client";

import { TEAM_INQUIRY, teamSignIn, type TeamReview } from "../../subscriptions/team-pricing";
import { SubmitButton } from "./submit-button";
import { TeamFields, TeamTotal } from "./team-review";
import Link from "next/link";
import { useState } from "react";

import { startSubscriptionCheckout } from "./actions";
import { NativeSignupForm } from "./native-signup-form";
import { classicPricing, individualSignIn } from "../../subscriptions/individual-pricing";

import { proSeatCents, type ProInterval } from "../../subscriptions/public-offer";
import type { DisplayDiscount, RegionalPrice } from "../../subscriptions/discount-pricing";
import { MAX_TEAM_SEATS, MIN_TEAM_SEATS } from "../../subscriptions/team-contracts";

export type SubscriptionOption = {
  productId: string;
  priceId: string;
  volume?: ProInterval | null;
  discount?: DisplayDiscount | null | "unavailable";
  /** The lower price for one person in this buyer's country, for them to pick. */
  regional?: RegionalPrice | null;
  label: string;
  intervalCount: number;
  name: string;
  description: string | null;
  currency: string;
  price: string;
  unitAmount: number;
  billingInterval: "day" | "week" | "month" | "year";
};

type SubscriptionOptionsProps = {
  returnTo?: string | null;
  individual?: boolean;
  allowClassic?: boolean;
  /** Signed-out buyers start a native CB signup (flag on). Off: today's sign-in link. */
  nativeSignup?: boolean;
  checkoutAvailable: boolean;
  configured: boolean;
  options: SubscriptionOption[];
  signedIn: boolean;
  defaultPriceId: string | undefined;
  /** They came back with the regional price already picked. */
  regionalPicked?: boolean;
  /** The coupon read failed, so nobody knows today's price. */
  discountsUnread?: boolean;
};

function IncludedIcon() {
  return (
    <svg
      aria-hidden="true"
      className="mt-0.5 size-5 shrink-0 text-sage-foreground"
      fill="none"
      viewBox="0 0 20 20"
    >
      <path
        d="m4.5 10.25 3.25 3.25 7.75-8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.25"
      />
    </svg>
  );
}

export function SubscriptionOptions({
  returnTo = null,
  individual = false,
  allowClassic = false,
  nativeSignup = false,
  checkoutAvailable,
  configured,
  options,
  signedIn,
  defaultPriceId,
  regionalPicked = false,
  discountsUnread = false,
}: SubscriptionOptionsProps) {
  const [selectedPriceId, setSelectedPriceId] = useState(
    () => defaultPriceId ?? options.at(0)?.priceId ?? "",
  );
  const [quantity, setQuantity] = useState(1);
  const [useRegional, setUseRegional] = useState(regionalPicked);
  const selectedOption =
    options.find((option) => option.priceId === selectedPriceId) ?? options.at(0);

  if (!selectedOption) return null;

  const intervalLabel = selectedOption.label;
  const cadence =
    selectedOption.intervalCount === 1
      ? selectedOption.billingInterval
      : `${selectedOption.intervalCount} ${selectedOption.billingInterval}s`;
  const membershipName = options.at(0)?.name ?? selectedOption.name;
  const teamPurchase = quantity >= MIN_TEAM_SEATS;
  const unitCents = selectedOption.volume
    ? proSeatCents(selectedOption.volume, quantity)
    : Math.round(selectedOption.unitAmount * 100);
  const regional = teamPurchase || !checkoutAvailable ? null : selectedOption.regional;
  const picked = regional && useRegional ? regional : selectedOption.discount;
  const unavailable = picked === "unavailable";
  // A discount's total is for one person, and checkout takes none for a team.
  const discount = picked === "unavailable" || teamPurchase ? null : picked;
  const quotedCents = discount?.total ?? unitCents * quantity;
  const pricePerSeat = selectedOption.volume
    ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(unitCents / 100)
    : selectedOption.price;
  const totalPrice = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: selectedOption.currency,
    maximumFractionDigits: quotedCents % 100 === 0 ? 0 : 2,
  }).format(quotedCents / 100);

  return (
    <article className="overflow-hidden rounded-2xl bg-well shadow-well">
      <div className="grid gap-6 bg-surface-grad p-6 text-center sm:p-8">
        <div className="grid gap-2">
          <h2 className="text-balance text-2xl font-black tracking-tight">{membershipName}</h2>
          <p className="text-sm font-semibold text-muted-foreground">
            {teamPurchase
              ? `Full egghead access for ${quantity} people, managed from one account.`
              : (selectedOption.description ?? "Unlimited learning for one egghead account.")}
          </p>
        </div>

        {options.length > 1 ? (
          <fieldset className="@container mx-auto w-full max-w-[24rem]">
            <legend className="sr-only">Choose a billing interval</legend>
            {/* All in one row, or all below each other. Measured in rem, so larger text counts. */}
            <div className="grid gap-1.5 rounded-2xl bg-well p-1.5 shadow-well @[17rem]:auto-cols-fr @[17rem]:grid-flow-col">
              {options.map((option) => {
                const label = option.label;

                return (
                  <label className="relative cursor-pointer" key={option.priceId}>
                    <input
                      aria-label={label}
                      checked={option.priceId === selectedOption.priceId}
                      className="peer sr-only"
                      name="billingIntervalPreview"
                      onChange={() => setSelectedPriceId(option.priceId)}
                      type="radio"
                      value={option.priceId}
                    />
                    <span className="press flex min-h-12 items-center justify-center rounded-xl px-1 py-2 font-extrabold text-muted-foreground transition-[background-color,color,box-shadow] peer-checked:bg-surface-grad peer-checked:text-foreground peer-checked:shadow-btn-ghost peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring">
                      {label}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : null}

        <div className="grid gap-4">
          <div aria-live="polite" className="grid min-h-24 content-center gap-1">
            <p
              aria-label={
                discount
                  ? `${totalPrice} due today`
                  : `${totalPrice} total every ${cadence} for ${quantity} ${quantity === 1 ? "seat" : "seats"}`
              }
              className="flex items-end justify-center gap-1"
            >
              <span className="mb-7 text-sm font-extrabold text-muted-foreground">
                {selectedOption.currency.toLowerCase() === "usd"
                  ? "US"
                  : selectedOption.currency.toUpperCase()}
              </span>
              <span className="text-5xl font-black tracking-tight tabular-nums sm:text-6xl">
                {totalPrice}
              </span>
              <span className="mb-2 text-lg font-extrabold text-muted-foreground">
                {discount ? "today" : "/" + cadence}
              </span>
            </p>
            <p className="text-xs font-bold text-muted-foreground">
              {discount
                ? discount.duration.kind === "once"
                  ? `Then ${pricePerSeat} every ${cadence}.`
                  : discount.duration.kind === "forever"
                    ? `${totalPrice} every ${cadence}.`
                    : `${totalPrice} every ${cadence} for the first ${discount.duration.months} months, then ${pricePerSeat} every ${cadence}.`
                : `${pricePerSeat} per seat. Billed every ${cadence}.`}{" "}
              Cancel anytime.
            </p>
          </div>

          {regional ? (
            <div className="mx-auto grid w-full max-w-[24rem] gap-3 rounded-2xl bg-well p-4 text-left text-sm shadow-well">
              <p className="font-semibold">
                It looks like you’re in {regional.country}. The regular price for one person is{" "}
                {regional.percentOff}% lower there.
              </p>
              <label className="flex min-h-11 cursor-pointer items-center gap-3 font-extrabold">
                <input
                  aria-label="Use the regional price"
                  checked={useRegional}
                  className="size-5 shrink-0"
                  name="regionalPrice"
                  onChange={(event) => setUseRegional(event.currentTarget.checked)}
                  type="checkbox"
                />
                Use the regional price
              </label>
              <p className="text-xs font-semibold text-muted-foreground">
                It can’t be used for a team or together with another discount.
              </p>
            </div>
          ) : null}

          {individual ? (
            nativeSignup && !allowClassic ? null : (
              <div className="grid gap-2 text-sm">
                {nativeSignup ? null : (
                  <p>
                    For existing free accounts. Sign in, watch Pro lessons and manage your plan here
                    on the new egghead site.
                  </p>
                )}
                {allowClassic ? (
                  <a className="underline" href={classicPricing(selectedOption.volume)}>
                    New account, previous subscription or team? Continue on egghead.io.
                  </a>
                ) : null}
              </div>
            )
          ) : (
            <div className="mx-auto grid w-full max-w-[24rem] gap-2">
              <div className="flex items-center justify-center gap-3">
                <label className="text-sm font-extrabold" htmlFor="subscription-seats">
                  Seats
                </label>
                <input
                  aria-describedby="subscription-seats-help"
                  aria-label="Seats"
                  className="h-12 w-24 rounded-xl border border-border-strong bg-well px-3 text-center text-lg font-black tabular-nums shadow-well focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  id="subscription-seats"
                  max={MAX_TEAM_SEATS}
                  min={1}
                  onChange={(event) => {
                    const nextQuantity = event.currentTarget.valueAsNumber;
                    if (Number.isInteger(nextQuantity)) {
                      setQuantity(Math.min(MAX_TEAM_SEATS, Math.max(1, nextQuantity)));
                    }
                  }}
                  type="number"
                  value={quantity}
                />
              </div>
              <p
                className="whitespace-nowrap text-xs font-semibold text-muted-foreground"
                id="subscription-seats-help"
              >
                {teamPurchase
                  ? "Team account created after checkout."
                  : "2+ seats create a team account."}
              </p>
            </div>
          )}
        </div>

        {!checkoutAvailable ? (
          <p className="text-sm font-semibold">
            New memberships are closed. Plans are shown for reference.
          </p>
        ) : unavailable ? (
          <p role="alert">
            {discountsUnread
              ? "We couldn’t check for discounts just now, so this is the regular price. Reload the page to try again."
              : "This discount is unavailable for this plan."}
          </p>
        ) : signedIn ? (
          <form action={startSubscriptionCheckout} className="grid gap-3">
            {returnTo ? <input name="returnTo" type="hidden" value={returnTo} /> : null}
            {individual ? <input name="checkout" type="hidden" value="individual" /> : null}
            <input name="productId" type="hidden" value={selectedOption.productId} />
            <input name="priceId" type="hidden" value={selectedOption.priceId} />
            {discount ? (
              <>
                <input name="discountSelection" type="hidden" value={discount.selection} />
                <input name="discountKey" type="hidden" value={discount.key} />
              </>
            ) : null}
            <input name="quotedCents" type="hidden" value={quotedCents} />
            <input name="quantity" type="hidden" value={quantity} />
            <SubmitButton className="w-full" disabled={!checkoutAvailable} size="lg">
              {teamPurchase
                ? `Subscribe for ${quantity} seats`
                : `Subscribe ${intervalLabel.toLowerCase()}`}
            </SubmitButton>
            {!configured ? (
              <p className="text-xs font-semibold text-muted-foreground">
                Subscription checkout is not configured yet.
              </p>
            ) : null}
          </form>
        ) : individual && nativeSignup ? (
          <NativeSignupForm plan={selectedOption.volume} discount={discount} returnTo={returnTo} />
        ) : (
          <Link
            className="press inline-flex items-center justify-center rounded-full border border-yolk-shadow/40 bg-yolk-grad px-9 pt-[17px] pb-[15px] text-lg font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover"
            href={
              individual
                ? individualSignIn(selectedOption.volume, "start", returnTo, discount?.selection)
                : "/login?callbackUrl=/pricing"
            }
          >
            Sign in to subscribe
          </Link>
        )}

        {individual && !allowClassic ? (
          <Link className="text-sm underline" href="/checkout/support">
            Need help with a payment?
          </Link>
        ) : null}
      </div>

      <div className="grid gap-4 p-6 sm:p-8">
        <p className="font-extrabold">Every membership includes</p>
        <ul className="grid gap-3 font-bold">
          <li className="flex gap-3">
            <IncludedIcon />
            Full course and lesson access
          </li>
          <li className="flex gap-3">
            <IncludedIcon />
            New material as it ships
          </li>
          <li className="flex gap-3">
            <IncludedIcon />
            {teamPurchase
              ? "A private learning profile for every teammate"
              : "Progress saved to your egghead account"}
          </li>
          {teamPurchase ? (
            <li className="flex gap-3">
              <IncludedIcon />
              Invite, remove, and reassign seats anytime
            </li>
          ) : null}
        </ul>
      </div>
    </article>
  );
}

export function TeamOptions({
  plans,
  initialPlan,
  seats,
  signedIn,
  nativeSignup,
}: {
  plans: { interval: ProInterval; rates: Record<string, TeamReview> }[];
  initialPlan: ProInterval | null;
  seats: string;
  signedIn: boolean;
  nativeSignup: boolean;
}) {
  const [interval, setBillingInterval] = useState(initialPlan);
  const [raw, setRaw] = useState(seats);
  const plan = plans.find((row) => row.interval === interval);
  const review = /^[1-9]\d{0,2}$/.test(raw) ? plan?.rates[raw] : undefined;
  const invalid = !/^(?:[2-9]|[1-9]\d|100)$/.test(raw);
  return (
    <article className="mx-auto grid w-full max-w-[32rem] gap-5 rounded-2xl border border-border p-6 text-center">
      <h2 className="text-2xl font-black">Team Pro</h2>
      <fieldset className="flex flex-wrap justify-center gap-4">
        <legend className="mb-2 font-bold">Billing interval</legend>
        {plans.map((row) => (
          <label key={row.interval} className="capitalize">
            <input
              type="radio"
              name="team-interval"
              aria-label={row.interval}
              checked={interval === row.interval}
              onChange={() => setBillingInterval(row.interval)}
            />{" "}
            {row.interval}
          </label>
        ))}
      </fieldset>
      <label className="font-bold">
        Seats including you{" "}
        <input
          className="w-24 rounded border border-border-strong bg-background p-2 text-center"
          aria-invalid={invalid}
          aria-label="Seats including you"
          inputMode="numeric"
          value={raw}
          onChange={(event) => setRaw(event.currentTarget.value)}
        />
      </label>
      {invalid ? <p role="alert">Enter a whole number from 2 to 100 seats.</p> : null}
      {!plan ? <p role="alert">Choose an available billing interval to see your total.</p> : null}
      {Number(raw) >= 30 ? (
        <a href={TEAM_INQUIRY} className="underline">
          Ask about invoicing or a larger team
        </a>
      ) : null}
      {review ? (
        <>
          <TeamTotal review={review} />
          {signedIn ? (
            <form action={startSubscriptionCheckout}>
              <TeamFields review={review} />
              <SubmitButton size="lg">Subscribe for {review.quantity} seats</SubmitButton>
            </form>
          ) : nativeSignup ? (
            <NativeSignupForm plan={review.interval} team={review} />
          ) : (
            <Link className="underline" href={teamSignIn(review)}>
              Sign in to subscribe
            </Link>
          )}
        </>
      ) : null}
      <Link className="underline" href="/checkout/support">
        Get help with a payment
      </Link>
    </article>
  );
}
