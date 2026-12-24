/**
 * The one origin for every emailed sign-in or join link and for the POST its
 * button sends (`/signin/link/continue`, `/team/invite/join`): Auth.js's
 * configured URL when set, selected the way Auth.js selects it (`??`, then an
 * empty value falls through), since its callback and session cookie live
 * there; otherwise the site URL, read only then. The link builders and both
 * Origin checks call this, so apex against www, or a domain move, can't turn
 * every click into a 403.
 */
export async function signInLinkOrigin(
  siteUrl: () => string | Promise<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  const configured = env["AUTH_URL"] ?? env["NEXTAUTH_URL"];
  return new URL(configured || (await siteUrl())).origin;
}

/**
 * The production sign-in origin: the single source every emailed sign-in or
 * join link builder and both POST checks default to, so a link and the check
 * on its click can't read different fallbacks (PR 231 r1).
 */
export function runtimeSignInOrigin() {
  return signInLinkOrigin(runtimeSiteUrl);
}

/** The site URL for the sign-in routes, loaded only when no Auth.js URL is
 * set, so they don't pull in the Stripe module otherwise. */
export async function runtimeSiteUrl() {
  const { getSiteUrl } = await import("../coursebuilder/stripe-provider");
  return getSiteUrl();
}
