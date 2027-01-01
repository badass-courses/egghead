"use client";

import { type ReactNode, useEffect, useState, useTransition } from "react";
import { linkCodeIn } from "../../../signup/link-code";
import { CheckingLink, useLinkHash } from "../../link-hash";
import { reviewSignupLink } from "./review-action";
import type { SignupLinkQuery } from "./review";

/** What the link's code is for, asked from the server with a POST: only it knows the price.
 * In a transition of this component, so that a redirect or an error takes the page along. */
export function ReviewBehindHash({ query }: { readonly query: SignupLinkQuery }) {
  const hash = useLinkHash();
  const [, startTransition] = useTransition();
  const [review, setReview] = useState<{ hash: string; shown: ReactNode } | null>(null);
  useEffect(() => {
    if (hash === null) return undefined;
    let current = true;
    startTransition(async () => {
      const shown = await reviewSignupLink(linkCodeIn(hash), query);
      if (current) startTransition(() => setReview({ hash, shown }));
    });
    return () => {
      current = false;
    };
  }, [hash, query, startTransition]);
  return review && review.hash === hash ? (
    review.shown
  ) : (
    <CheckingLink label="Loading checkout details" />
  );
}
