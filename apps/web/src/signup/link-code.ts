/** An emailed link's one-time code stands behind the `#`. A browser keeps that part to itself,
 * so the code isn't in the address of any request; the page's button posts it. Links sent
 * before had it in `?t=`, and the pages still take that. A script that reports the page's address,
 * for errors or visits, has to leave out the part behind the `#`.
 * No imports: the browser reads this too. */
export const withLinkCode = (address: string, code: string) =>
  `${address}#t=${encodeURIComponent(code)}`;

export const linkCodeIn = (hash: string) => new URLSearchParams(hash.replace(/^#/, "")).get("t");

/** A sign-in link's code. Only the shape: using it up is what proves it. */
export function parseSignInLinkSecret(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
