"use client";

import { useSyncExternalStore } from "react";
import { PendingAction } from "./loading-states";

function subscribe(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

/** What stands behind the `#`, which only the browser knows. Null until the script runs, so
 * the server renders that too, and it stays when the script never runs. */
export const useLinkHash = () =>
  useSyncExternalStore<string | null>(
    subscribe,
    () => window.location.hash,
    () => null,
  );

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
