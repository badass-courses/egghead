"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  ANONYMOUS_NAV_ACCOUNT,
  NAV_ACCOUNT_LATER_MS,
  onNavAccountChange,
  onSignedOutInAnotherTab,
  parseNavAccountState,
  shouldRefreshNavAccount,
  tellOtherTabsSignedOut,
  type NavAccountChange,
  type NavAccountState,
} from "../coursebuilder/nav-account";
import { dropPersonalPages } from "./not-kept";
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

type OpenChange = NavAccountChange & {
  /** The one later check, once it is planned. */
  timer?: ReturnType<typeof setTimeout>;
  /** That check is due. It is the last one made for this change. */
  last: boolean;
};

/** Whether this answer shows what the change led to. After signing out only an answer
 * without a name does. After another change any does, if the action was through. */
function settles(change: OpenChange, account: NavAccountState) {
  if (change.last) return true;
  return change.signsOut ? account.displayName === null : change.over;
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
//
// That check can come too early, because the action may still be running when its
// form goes, or it can fail. Then the minute isn't used up, and it is made once
// more by itself, NAV_ACCOUNT_LATER_MS later. See `settles`.
//
// A page that the browser brings back from memory is as it was left, and somebody may have
// signed out since. So the name goes, and the account is checked at once. Going back inside
// the site is an ordinary navigation and keeps its minute.
//
// Once the server says that nobody is signed in any more, the other open tabs hear of it.
// They share the session, so they show it at once and ask nothing. A document that has shown
// a personal page is loaded again then, in this tab and in the others: see not-kept.tsx.
// So is one that finds out by its own check: it belongs to the person the server last named,
// until a form in it changes that name. Two people with the same name, or without one, look
// like the same person here.
export function SiteNavWithAccount({ freeMode = false }: { freeMode?: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const [state, setState] = useState<NavAccountState | "failed" | null>(null);
  const lastStartedAt = useRef<number | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  /** The last change in this document, until an answer settles it. */
  const open = useRef<OpenChange | null>(null);
  /** The name in the last answer in this document. After a fresh load there is none, so a page
   * for nobody isn't loaded again and again. */
  const lastName = useRef<string | null>(null);
  /** Each new number here is checked at once, whatever the minute says. */
  const [asked, setAsked] = useState(0);
  const askedBefore = useRef(0);

  // On its own, not with the checks below: signing out leads to another page, and the
  // form's page can go after those have stopped listening.
  useEffect(() => {
    /** An open check may have been answered before what we've just heard. */
    const dropCheck = () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
    const forget = () => {
      clearTimeout(open.current?.timer);
      open.current = null;
    };
    const stop = onNavAccountChange((change) => {
      // Another change doesn't settle a sign-out that's still open.
      const signsOut = change.signsOut || open.current?.signsOut === true;
      forget();
      open.current = { ...change, signsOut, last: false };
      dropCheck();
      if (change.signsOut) setState("failed");
      setAsked((last) => last + 1);
    });
    const stopOthers = onSignedOutInAnotherTab(() => {
      forget();
      // A check that's dropped doesn't count. Somebody can be signed in again by now.
      if (inFlight.current) lastStartedAt.current = null;
      dropCheck();
      lastName.current = null;
      setState(ANONYMOUS_NAV_ACCOUNT);
      dropPersonalPages();
    });
    const broughtBack = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      dropCheck();
      setState(null);
      setAsked((last) => last + 1);
    };
    window.addEventListener("pageshow", broughtBack);
    return () => {
      window.removeEventListener("pageshow", broughtBack);
      stop();
      stopOthers();
      forget();
    };
  }, []);

  useEffect(() => {
    if (freeMode) return undefined;
    if (askedBefore.current !== asked) {
      askedBefore.current = asked;
      lastStartedAt.current = null;
    }

    /** The next page or focus may ask at once, and one check is made without either. */
    const askLater = (change: OpenChange) => {
      lastStartedAt.current = null;
      if (change.last || change.timer !== undefined) return;
      change.timer = setTimeout(() => {
        change.last = true;
        setAsked((last) => last + 1);
      }, NAV_ACCOUNT_LATER_MS);
    };

    /** Says whether the answer confirms that somebody signed out here. */
    const compare = (change: OpenChange, account: NavAccountState) => {
      if (!settles(change, account)) {
        askLater(change);
        return false;
      }
      clearTimeout(change.timer);
      open.current = null;
      return change.signsOut && account.displayName === null;
    };

    const take = (account: NavAccountState) => {
      setState(account);
      const before = lastName.current;
      const now = account.displayName;
      lastName.current = now;
      // Looked at first, because this answer may settle the change.
      const renamedHere = now !== null && open.current?.signsOut === false;
      const signedOutHere = open.current !== null && compare(open.current, account);
      if (signedOutHere) tellOtherTabsSignedOut();
      const somebodyElse = before !== null && now !== before && !renamedHere;
      if (signedOutHere || somebodyElse) dropPersonalPages();
    };

    const load = () => {
      const now = Date.now();
      if (inFlight.current || !shouldRefreshNavAccount(lastStartedAt.current, now)) return;
      lastStartedAt.current = now;
      const current = new AbortController();
      inFlight.current = current;
      readNavAccount(current.signal, () => router.refresh())
        .then((account) => {
          if (!current.signal.aborted) take(account);
          return account;
        })
        .catch(() => {
          if (current.signal.aborted) return;
          setState((last) => last ?? "failed");
          if (open.current) askLater(open.current);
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
  }, [pathname, freeMode, router, asked]);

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
