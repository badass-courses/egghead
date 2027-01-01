"use client";

import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useState, useTransition } from "react";
import { linkCodeIn } from "../../../signup/link-code";
import { CheckingLink, useLinkHash } from "../../link-hash";
import { PendingAction } from "../../loading-states";
import { reviewSignupLink } from "./review-action";
import type { SignupLinkQuery } from "./review";

/** The request failed, and it only reads. A reload also helps after a release, when this page
 * asks for something the server no longer has. */
const notLoaded = (
  <>
    <h1 className="text-balance text-3xl font-black tracking-tight">
      We couldn&rsquo;t load this page
    </h1>
    <p className="font-semibold text-muted-foreground">Your link still works.</p>
    <button
      className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
      onClick={() => window.location.reload()}
      type="button"
    >
      Try again
    </button>
  </>
);

/** What to show for a link: the server's answer, or how to ask again. A redirect is an error
 * too, and stays one: Next takes the page along. */
export async function reviewOrRetry(hash: string, query: unknown): Promise<ReactNode> {
  try {
    return await reviewSignupLink(linkCodeIn(hash), query);
  } catch (error) {
    unstable_rethrow(error);
    return notLoaded;
  }
}

type Review = { readonly hash: string; readonly shown: ReactNode };

/** `hash` is null until the script runs. An answer counts only for the link it was for. */
export function ReviewFor({ hash, review }: { hash: string | null; review: Review | null }) {
  const label = "Loading checkout details";
  if (hash === null) return <CheckingLink label={label} />;
  return review?.hash === hash ? review.shown : <PendingAction label={label} />;
}

/** What the link's code is for, asked from the server with a POST: only it knows the price.
 * In a transition of this component, so that a redirect takes the page along. */
export function ReviewBehindHash({ query }: { readonly query: SignupLinkQuery }) {
  const hash = useLinkHash();
  // As text: the same question stays the same when the page renders again.
  const asked = JSON.stringify(query);
  const [, startTransition] = useTransition();
  const [review, setReview] = useState<Review | null>(null);
  useEffect(() => {
    if (hash === null) return undefined;
    let current = true;
    startTransition(async () => {
      const shown = await reviewOrRetry(hash, JSON.parse(asked));
      if (current) startTransition(() => setReview({ hash, shown }));
    });
    return () => {
      current = false;
    };
  }, [hash, asked, startTransition]);
  return <ReviewFor hash={hash} review={review} />;
}
