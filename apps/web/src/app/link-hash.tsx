"use client";

import { useState, useSyncExternalStore } from "react";
import { PendingAction } from "./loading-states";

function subscribe(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

/** An emailed link has one of these behind the `#`, also when its code is cut off. */
function isEmailed(hash: string) {
  const parts = new URLSearchParams(hash.replace(/^#/, ""));
  return parts.has("t") || parts.has("a");
}

/** A link on the page itself takes the code out of the address, like the footer's `#top`. The
 * link from the email is as good as before. Another emailed link always takes its place, even
 * a damaged one: nobody may get the button of a link they didn't open. */
export const hashToUse = (before: string | null, now: string | null) =>
  before !== null && isEmailed(before) && now !== null && !isEmailed(now) ? before : now;

/** What stands behind the `#`, which only the browser knows. Null until the script runs, so
 * the server renders that too, and it stays when the script never runs. */
export function useLinkHash(): string | null {
  const now = useSyncExternalStore<string | null>(
    subscribe,
    () => window.location.hash,
    () => null,
  );
  const [before, setBefore] = useState(now);
  const hash = hashToUse(before, now);
  if (hash !== before) setBefore(hash);
  return hash;
}

/** In place of the button for as long as the hash is null. */
export function CheckingLink({ label }: { readonly label: string }) {
  return (
    <>
      <PendingAction label={label} />
      <p className="text-muted-foreground">
        If this page stays like this, turn on JavaScript in your browser and open the link from your
        email again.
      </p>
    </>
  );
}
