"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  NAV_ACCOUNT_CHANGED,
  NAV_SIGNED_OUT,
  parseNavAccountState,
  shouldRefreshNavAccount,
  type NavAccountState,
} from "../coursebuilder/nav-account";
import { SiteNavView } from "./site-nav";

const postClaim = () =>
  fetch("/api/nav-account", {
    method: "POST",
    headers: { "X-Egghead-Claim-Lessons": "1" },
  });

async function claimWatchedLessons(refresh: () => void) {
  const first = await postClaim();
  const result = first.status === 202 ? await postClaim() : first;
  if (result.status === 204) refresh();
}

/** Far longer than a good answer takes. An open check holds back the next one. */
const NAV_ACCOUNT_LIMIT_MS = 10_000;

/** The answer with its body, or a throw when that takes too long. */
async function fetchNavAccount(signal: AbortSignal) {
  // `AbortSignal.any` would join the two, but older browsers don't have it.
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener("abort", stop);
  const limit = setTimeout(stop, NAV_ACCOUNT_LIMIT_MS);
  try {
    const response = await fetch("/api/nav-account", {
      cache: "no-store",
      signal: request.signal,
    });
    if (!response.ok) throw new Error("The account check failed");
    const body: unknown = await response.json();
    return { body, headers: response.headers };
  } finally {
    clearTimeout(limit);
    signal.removeEventListener("abort", stop);
  }
}

/** Throws when the check failed. That is not the same as "nobody is signed in". */
async function readNavAccount(signal: AbortSignal, refresh: () => void): Promise<NavAccountState> {
  const { body, headers } = await fetchNavAccount(signal);
  const account = parseNavAccountState(body);
  if (!account) throw new Error("The account check gave no account state");
  if (
    !signal.aborted &&
    account.displayName !== null &&
    headers.get("X-Egghead-Claim-Lessons") === "1"
  ) {
    // A failed claim leaves the cookie for the next account refresh.
    void claimWatchedLessons(refresh).catch(() => undefined);
  }
  return account;
}

// The account state loads in the browser so no layout reads the session on
// the server; see src/coursebuilder/nav-account.ts for why. Until it arrives
// the nav shows the same "unknown" state as the old streamed Suspense
// fallback. A failed, malformed or too slow response keeps what the last good
// one said. Without one there is nothing to keep, so the nav offers "Sign in"
// and never sits on "Account" forever.
//
// It loads once per document, then refreshes on navigation or window focus
// at most once every NAV_ACCOUNT_REFRESH_MS (one minute). Signing in is always
// a full page load, so it starts fresh. Signing out, a new display name and a
// team seat stay in this document: their forms hold `NavAccountFollows`, which
// has the account checked at once. After signing out the name goes before that
// check, so one that fails can't leave it there.
export function SiteNavWithAccount({ freeMode = false }: { freeMode?: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const [state, setState] = useState<NavAccountState | "failed" | null>(null);
  const lastStartedAt = useRef<number | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  /** How often the account changed in this document. Each time is checked at once. */
  const [changes, setChanges] = useState(0);
  const changesChecked = useRef(0);

  // On its own, not with the checks below: signing out leads to another page, and the
  // form's page can go after those have stopped listening.
  useEffect(() => {
    const changed = () => {
      // An open check may have been answered before the change.
      inFlight.current?.abort();
      inFlight.current = null;
      setChanges((last) => last + 1);
    };
    const signedOut = () => {
      setState("failed");
      changed();
    };
    window.addEventListener(NAV_ACCOUNT_CHANGED, changed);
    window.addEventListener(NAV_SIGNED_OUT, signedOut);
    return () => {
      window.removeEventListener(NAV_ACCOUNT_CHANGED, changed);
      window.removeEventListener(NAV_SIGNED_OUT, signedOut);
    };
  }, []);

  useEffect(() => {
    if (freeMode) return undefined;
    if (changesChecked.current !== changes) {
      changesChecked.current = changes;
      lastStartedAt.current = null;
    }

    const load = () => {
      const now = Date.now();
      if (inFlight.current || !shouldRefreshNavAccount(lastStartedAt.current, now)) return;
      lastStartedAt.current = now;
      const current = new AbortController();
      inFlight.current = current;
      readNavAccount(current.signal, () => router.refresh())
        .then((account) => {
          if (!current.signal.aborted) setState(account);
          return account;
        })
        .catch(() => {
          if (!current.signal.aborted) setState((last) => last ?? "failed");
        })
        .finally(() => {
          if (inFlight.current === current) inFlight.current = null;
        });
    };

    load();
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener("focus", load);
      if (inFlight.current) {
        // An unfinished load does not count, so the next effect retries.
        inFlight.current.abort();
        inFlight.current = null;
        lastStartedAt.current = null;
      }
    };
  }, [pathname, freeMode, router, changes]);

  if (freeMode || !state)
    return <SiteNavView accountState="unknown" freeMode={freeMode} pathname={pathname} />;

  if (state === "failed")
    return <SiteNavView accountState="unchecked" freeMode={freeMode} pathname={pathname} />;

  if (state.displayName === null) {
    return <SiteNavView accountState="anonymous" freeMode={freeMode} pathname={pathname} />;
  }

  return (
    <SiteNavView
      account={{ displayName: state.displayName, hasProSubscription: state.hasProSubscription }}
      accountState="authenticated"
      freeMode={freeMode}
      pathname={pathname}
    />
  );
}
