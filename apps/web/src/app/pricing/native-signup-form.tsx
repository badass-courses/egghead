"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@egghead/ui/button";

import { teamSignIn, type TeamReview } from "../../subscriptions/team-pricing";
import { SubmitButton } from "./submit-button";
import { TeamFields } from "./team-review";
import { startNativeSignup } from "./actions";
import { individualSignIn } from "../../subscriptions/individual-pricing";
import type { DisplayDiscount } from "../../subscriptions/discount-pricing";
import type { ProInterval } from "../../subscriptions/public-offer";

/** Names this press of the button, so the server can tell a request the browser sent
 * twice from one the buyer asked for again. */
function sendTheLink(form: FormData) {
  form.set("press", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return startNativeSignup(form);
}

/** Enter, then confirm: nothing is sent until the buyer has seen the address. */
export function NativeSignupForm({
  plan,
  discount,
  returnTo,
  team,
}: {
  returnTo?: string | null;
  team?: TeamReview;
  discount?: DisplayDiscount | null | undefined;
  plan: ProInterval | null | undefined;
}) {
  const [email, setEmail] = useState("");
  const [confirming, setConfirming] = useState(false);
  const shown = email.trim();
  if (confirming)
    return (
      <form action={sendTheLink} className="grid gap-3">
        <input name="email" type="hidden" value={shown} />
        <input name="confirmed" type="hidden" value="1" />
        {discount ? (
          <>
            <input name="discountSelection" type="hidden" value={discount.selection} />
            <input name="discountKey" type="hidden" value={discount.key} />
            <input name="quotedCents" type="hidden" value={discount.total} />
          </>
        ) : null}
        {team ? (
          <TeamFields review={team} />
        ) : plan ? (
          <input name="plan" type="hidden" value={plan} />
        ) : null}
        {returnTo && !team ? <input name="returnTo" type="hidden" value={returnTo} /> : null}
        <p className="text-sm font-semibold">
          We&rsquo;ll email a link to continue to <strong className="break-all">{shown}</strong>.
        </p>
        <SubmitButton className="w-full" size="lg">
          Send the link
        </SubmitButton>
        <button className="text-sm underline" onClick={() => setConfirming(false)} type="button">
          Use a different email
        </button>
      </form>
    );
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (event.currentTarget.reportValidity()) setConfirming(true);
      }}
    >
      <label className="text-sm font-extrabold" htmlFor="native-signup-email">
        Email
      </label>
      <input
        aria-label="Email"
        autoComplete="email"
        className="h-12 w-full min-w-0 rounded-xl border border-border-strong bg-well px-3 text-lg shadow-well focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        id="native-signup-email"
        maxLength={254}
        onChange={(event) => setEmail(event.currentTarget.value)}
        required
        type="email"
        value={email}
      />
      <Button className="w-full" size="lg" type="submit">
        Continue
      </Button>
      <Link
        className="text-center text-sm underline"
        href={
          team ? teamSignIn(team) : individualSignIn(plan, "start", returnTo, discount?.selection)
        }
      >
        Already have an account? Sign in
      </Link>
    </form>
  );
}
