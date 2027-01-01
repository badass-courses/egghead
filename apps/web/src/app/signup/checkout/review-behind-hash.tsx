"use client";

import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useState, useTransition } from "react";
import { linkCodeIn } from "../../../signup/link-code";
import { CheckingLink, useLinkHash } from "../../link-hash";
import { PendingAction } from "../../loading-states";
import { reviewSignupLink } from "./review-action";
import type { SignupLinkQuery } from "./review";

/** Nothing here uses the link up, and that's all we know without an answer. A reload also helps
 * after a release, when this page asks for something the server no longer has. */
function AskAgain({ hash }: { readonly hash: string }) {
  return (
    <>
      <p className="font-semibold text-muted-foreground">
        Opening this page didn&rsquo;t use up your link.
      </p>
      <button
        className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
        onClick={() => {
          // The address may have lost the code since (link-hash.tsx).
          window.location.hash = hash;
          window.location.reload();
        }}
        type="button"
      >
        Try again
      </button>
    </>
  );
}

/** What to show for a link: the server's answer, or how to ask again. A redirect is an error
 * too, and stays one: Next takes the page along. */
export async function reviewOrRetry(hash: string, query: unknown): Promise<ReactNode> {
  try {
    return await reviewSignupLink(linkCodeIn(hash), query);
  } catch (error) {
    unstable_rethrow(error);
    return (
      <>
        <h1 className="text-balance text-3xl font-black tracking-tight">
          We couldn&rsquo;t load this page
        </h1>
        <AskAgain hash={hash} />
      </>
    );
  }
}

type Review = { readonly hash: string; readonly shown: ReactNode };

type Shown = {
  readonly hash: string | null;
  readonly review: Review | null;
  /** The link whose answer is taking long. */
  readonly late: string | null;
};

/** `hash` is null until the script runs. An answer counts only for the link it was for. */
export function ReviewFor({ hash, review, late }: Shown) {
  const label = "Loading checkout details";
  if (hash === null) return <CheckingLink label={label} />;
  if (review?.hash === hash) return review.shown;
  return (
    <>
      <PendingAction label={label} />
      {late === hash ? (
        <>
          <p className="font-semibold">This is taking longer than usual.</p>
          <AskAgain hash={hash} />
        </>
      ) : null}
    </>
  );
}

/** Then there is a button to ask again. The answer still counts when it comes. */
const LATE_MS = 15_000;

/** What the link's code is for, asked from the server with a POST: only it knows the price.
 * In a transition of this component, so that a redirect takes the page along. */
export function ReviewBehindHash({ query }: { readonly query: SignupLinkQuery }) {
  const hash = useLinkHash();
  // As text: the same question stays the same when the page renders again.
  const asked = JSON.stringify(query);
  const [, startTransition] = useTransition();
  const [review, setReview] = useState<Review | null>(null);
  const [late, setLate] = useState<string | null>(null);
  useEffect(() => {
    if (hash === null) return undefined;
    let current = true;
    startTransition(async () => {
      const shown = await reviewOrRetry(hash, JSON.parse(asked));
      if (current) startTransition(() => setReview({ hash, shown }));
    });
    const timer = setTimeout(() => setLate(hash), LATE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
      setLate(null);
    };
  }, [hash, asked, startTransition]);
  return <ReviewFor hash={hash} late={late} review={review} />;
}
