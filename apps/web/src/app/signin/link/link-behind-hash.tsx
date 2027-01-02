"use client";

import type { ReactNode } from "react";
import { linkCodeIn, parseSignInLinkSecret } from "../../../signup/link-code";
import { sealedAddressIn } from "../../../signup/sealed-address";
import { CheckingLink, useLinkHash } from "../../link-hash";
import { LinkHeading, ONE_MORE_STEP, SignInButton } from "./sign-in-button";

type Props = {
  readonly next: string;
  /** The address this browser is signed in with. */
  readonly signedInAs: string | null;
  /** What to show when there is no link in the address. */
  readonly over: ReactNode;
  /** Whether a link that brings an old account back works. */
  readonly oldAccounts: boolean;
};

/** `hash` is null until the script runs. */
export function LinkFrom({
  hash,
  next,
  signedInAs,
  over,
  oldAccounts,
}: Props & { readonly hash: string | null }) {
  if (hash === null)
    return (
      <>
        <LinkHeading>{ONE_MORE_STEP}</LinkHeading>
        <CheckingLink label="Checking your sign-in link" />
      </>
    );
  const to = { next, signedInAs };
  const secret = parseSignInLinkSecret(linkCodeIn(hash));
  if (secret) return <SignInButton {...to} name="t" value={secret} />;
  const sealed = oldAccounts ? sealedAddressIn(hash) : null;
  return sealed ? <SignInButton {...to} name="a" value={sealed} /> : over;
}

/** The button for a link whose code is behind the `#`. */
export function LinkBehindHash(props: Props) {
  return <LinkFrom {...props} hash={useLinkHash()} />;
}
