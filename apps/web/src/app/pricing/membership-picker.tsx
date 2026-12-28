"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { individualPricing } from "../../subscriptions/individual-pricing";
import { proSeatCents, type ProInterval } from "../../subscriptions/public-offer";
import { MAX_TEAM_SEATS, MIN_TEAM_SEATS } from "../../subscriptions/team-contracts";
import { teamPricing } from "../../subscriptions/team-pricing";

const periods = {
  annual: { label: "Annual", unit: "year", frequency: "annually" },
  quarterly: { label: "Quarterly", unit: "quarter", frequency: "quarterly" },
  monthly: { label: "Monthly", unit: "month", frequency: "monthly" },
};
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
});
const segment =
  "min-h-11 rounded-xl px-1 font-extrabold text-muted-foreground aria-pressed:bg-foreground aria-pressed:text-background focus-visible:outline-2 focus-visible:outline-ring";
const reviewClass =
  "press mt-4 w-full disabled:opacity-50 flex min-h-12 items-center justify-center rounded-full border border-yolk-shadow/40 bg-yolk-grad font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover";
const step = "size-11 text-xl font-bold disabled:opacity-30";

export function MembershipPicker({
  initialPlan,
  offerQuery,
  returnTo,
}: {
  initialPlan: ProInterval;
  offerQuery: string;
  returnTo: string | null;
}) {
  const [team, setTeam] = useState(false);
  const [interval, setIntervalChoice] = useState(initialPlan);
  const [seats, setSeats] = useState("5");
  const quantity = team ? Number(seats) : 1;
  const valid =
    !team || (/^[1-9]\d*$/.test(seats) && quantity >= MIN_TEAM_SEATS && quantity <= MAX_TEAM_SEATS);
  const unit = valid ? proSeatCents(interval, quantity) / 100 : 0;
  const savings =
    valid && interval === "annual"
      ? ((12 * proSeatCents("monthly", quantity)) / 100 - unit) * quantity
      : 0;
  const plan = team ? "Team Pro" : "Individual Pro";
  const period = periods[interval];
  const benefits = team
    ? [
        "Unlimited courses and lessons",
        "Private progress for each learner",
        "Invite people and reassign seats",
      ]
    : [
        "Unlimited courses and lessons",
        "Save your learning progress",
        "Get new lessons as they ship",
      ];

  return (
    <section className="breakout mx-auto grid w-full max-w-3xl gap-6">
      <header className="text-center">
        <h1 className="text-4xl font-black tracking-tight">Who’s learning?</h1>
        <p className="mt-2 text-muted-foreground">
          Get every egghead course and lesson, including new releases.
        </p>
      </header>
      <fieldset
        aria-label="Membership"
        className="mx-auto grid w-full max-w-sm grid-cols-2 rounded-2xl bg-well p-1 shadow-well"
      >
        <button
          type="button"
          className={segment}
          aria-pressed={!team}
          onClick={() => setTeam(false)}
        >
          Just me
        </button>
        <button type="button" className={segment} aria-pressed={team} onClick={() => setTeam(true)}>
          My team
        </button>
      </fieldset>
      <article className="grid gap-6 rounded-3xl border border-border-strong bg-surface-grad p-4 sm:p-6 md:grid-cols-2">
        <div className="contents md:block">
          <div>
            <div className="mb-3 flex h-16 items-end -space-x-4 md:mb-4">
              {team && (
                <Image
                  src="/android-chrome-192x192.png"
                  width={48}
                  height={48}
                  alt=""
                  className="-rotate-12"
                />
              )}
              <Image
                src="/android-chrome-192x192.png"
                width={64}
                height={64}
                alt=""
                className="relative z-10"
              />
              {team && (
                <Image
                  src="/android-chrome-192x192.png"
                  width={48}
                  height={48}
                  alt=""
                  className="rotate-12"
                />
              )}
            </div>
            <h2 className="text-2xl font-black tracking-tight">{plan}</h2>
            <p className="mt-1 text-muted-foreground">
              {team ? "One subscription for everyone." : "Your own learning account."}
            </p>
          </div>
          <ul className="order-last grid gap-3 text-sm font-semibold md:mt-6">
            {benefits.map((benefit) => (
              <li key={benefit} className="flex gap-2">
                <span aria-hidden="true" className="text-sage-foreground">
                  ✓
                </span>
                {benefit}
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">
          <fieldset
            aria-label="Billing frequency"
            className="grid grid-cols-3 rounded-2xl bg-well p-1 text-sm shadow-well"
          >
            {(["annual", "quarterly", "monthly"] as const).map((value) => (
              <button
                type="button"
                key={value}
                className={segment}
                aria-pressed={interval === value}
                onClick={() => setIntervalChoice(value)}
              >
                {periods[value].label}
              </button>
            ))}
          </fieldset>
          <div className="my-4 flex min-h-12 items-center justify-between gap-2">
            {team ? (
              <>
                <label htmlFor="team-size" className="font-bold">
                  Seats
                  <span className="block text-xs text-muted-foreground">
                    {MIN_TEAM_SEATS}–{MAX_TEAM_SEATS} people
                  </span>
                </label>
                <div className="flex items-center rounded-xl border border-border-strong">
                  <button
                    type="button"
                    className={step}
                    aria-label="Remove seat"
                    disabled={!valid || quantity <= MIN_TEAM_SEATS}
                    onClick={() => setSeats(String(quantity - 1))}
                  >
                    −
                  </button>
                  <input
                    id="team-size"
                    aria-label="Seats"
                    inputMode="numeric"
                    className="h-11 w-10 text-center font-extrabold tabular-nums"
                    value={seats}
                    aria-invalid={!valid}
                    onChange={(e) => setSeats(e.target.value)}
                  />
                  <button
                    type="button"
                    className={step}
                    aria-label="Add seat"
                    disabled={!valid || quantity >= MAX_TEAM_SEATS}
                    onClick={() => setSeats(String(quantity + 1))}
                  >
                    +
                  </button>
                </div>
              </>
            ) : (
              <>
                <strong>Individual Pro</strong>
                <span className="text-sm text-muted-foreground">1 person</span>
              </>
            )}
          </div>
          <div
            aria-live="polite"
            aria-atomic="true"
            className="min-h-32 border-t border-dashed border-border-strong pt-4"
          >
            {valid ? (
              <>
                <p>
                  <strong className="text-4xl font-black tracking-tight tabular-nums">
                    {dollars.format(unit * quantity)}
                  </strong>{" "}
                  / {period.unit}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {team
                    ? `${quantity} seats × ${dollars.format(unit)} per seat`
                    : `1 seat · List price · Billed ${period.frequency}`}
                </p>
                {savings > 0 && (
                  <p className="mt-2 w-fit rounded-md bg-yolk-grad px-2 py-1 text-xs font-bold text-yolk-foreground">
                    Save {dollars.format(savings)} a year vs. monthly
                  </p>
                )}
              </>
            ) : (
              <p>
                Enter a whole number from {MIN_TEAM_SEATS} to {MAX_TEAM_SEATS} seats.
              </p>
            )}
          </div>
          {valid ? (
            <Link
              prefetch={false}
              className={reviewClass}
              href={
                team
                  ? teamPricing({ interval, quantity })
                  : individualPricing(interval, "start", returnTo) + offerQuery
              }
            >
              Review {plan} →
            </Link>
          ) : (
            <button type="button" className={reviewClass} disabled>
              Review {plan} →
            </button>
          )}
        </div>
      </article>
    </section>
  );
}
