"use client";

import { type ReactNode, useSyncExternalStore } from "react";
import { sealedAddressIn } from "../../../signup/sealed-address";
import { PendingAction } from "../../loading-states";
import { SignInButton } from "./sign-in-button";

type Props = {
  readonly next: string;
  /** What to show when there is no link in the address. */
  readonly over: ReactNode;
};

/** `hash` is null until the script runs, so the server renders that too, and it stays when
 * the script never runs. */
export function LinkFrom({ hash, next, over }: Props & { readonly hash: string | null }) {
  if (hash === null)
    return (
      <>
        <PendingAction label="Checking your sign-in link" />
        <p className="text-muted-foreground">
          If this page stays like this, turn on JavaScript in your browser and open the link from
          your email again.
        </p>
      </>
    );
  const sealed = sealedAddressIn(hash);
  return sealed ? <SignInButton name="a" next={next} value={sealed} /> : over;
}

function subscribe(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

/** The button for a link whose code is behind the `#`. Only the browser knows that part. */
export function LinkBehindHash(props: Props) {
  const hash = useSyncExternalStore<string | null>(
    subscribe,
    () => window.location.hash,
    () => null,
  );
  return <LinkFrom {...props} hash={hash} />;
}
