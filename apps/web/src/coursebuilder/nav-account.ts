// Account state for the site nav, read by the browser after hydration.
//
// The root layout must not read the session on the server. Under
// cacheComponents, a notFound() on any generateStaticParams route renders the
// error tree in Next's legacy prerender store. A cookie read there sets
// revalidate to 0, and Next 16 then answers 500 instead of 404. The nav fetches
// this payload client-side instead.

export type NavAccountState = {
  displayName: string | null;
  hasProSubscription: boolean;
  /** Which account this is, to tell one from another. The nav compares it and nothing else: it
   * is never shown, logged or sent. Not there when the server didn't say. */
  accountKey?: string | null;
};

export const ANONYMOUS_NAV_ACCOUNT: NavAccountState = {
  displayName: null,
  hasProSubscription: false,
  accountKey: null,
};

export function navAccountState(
  account: { displayName: string; hasProSubscription: boolean; accountKey: string } | null,
): NavAccountState {
  if (!account) return ANONYMOUS_NAV_ACCOUNT;
  const { displayName, hasProSubscription, accountKey } = account;
  return { displayName, hasProSubscription, accountKey };
}

export function navAccountResponse(state: NavAccountState) {
  return Response.json(state, {
    status: 200,
    headers: { "cache-control": "private, no-store" },
  });
}

export function parseNavAccountState(value: unknown): NavAccountState | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("displayName" in value) || !("hasProSubscription" in value)) return null;
  const { displayName, hasProSubscription } = value;
  if (displayName !== null && typeof displayName !== "string") return null;
  if (typeof hasProSubscription !== "boolean") return null;
  const accountKey = "accountKey" in value ? value.accountKey : undefined;
  return accountKey === null || typeof accountKey === "string"
    ? { displayName, hasProSubscription, accountKey }
    : { displayName, hasProSubscription };
}

/** What a form in this document did to the account the nav shows. */
export type NavAccountChange = {
  readonly signsOut: boolean;
  /** Its action is through. False when the form went while it was still running: it led
   * to another page, or somebody clicked on before the answer. */
  readonly over: boolean;
};
const changeListeners = new Set<(change: NavAccountChange) => void>();
export function onNavAccountChange(listener: (change: NavAccountChange) => void) {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}
export function navAccountChanged(change: NavAccountChange) {
  for (const listener of changeListeners) listener(change);
}

const SIGNED_OUT_KEY = "egghead-signed-out";
/** Somebody signed out here, and the server has said so. The browser tells every other tab
 * of this site about the value, not this one. Then it goes, so nothing stays stored. A
 * browser that doesn't let us store it only means that the others find out by themselves. */
export function tellOtherTabsSignedOut() {
  try {
    window.localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
    window.localStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    // Best effort.
  }
}
export function onSignedOutInAnotherTab(listener: () => void) {
  const heard = (event: StorageEvent) => {
    if (event.key === SIGNED_OUT_KEY && event.newValue !== null) listener();
  };
  window.addEventListener("storage", heard);
  return () => window.removeEventListener("storage", heard);
}

/** How long after an answer that settles nothing the nav asks once more. */
export const NAV_ACCOUNT_LATER_MS = 5_000;

// The nav refreshes on navigation or window focus at most once a minute.
export const NAV_ACCOUNT_REFRESH_MS = 60_000;

export function shouldRefreshNavAccount(lastStartedAt: number | null, now: number): boolean {
  return lastStartedAt === null || now - lastStartedAt >= NAV_ACCOUNT_REFRESH_MS;
}
