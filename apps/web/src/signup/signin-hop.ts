/** The addresses that spend an emailed one-time link. */
type SignInLinkPath = "/api/auth/callback/postmark" | "/signin/link/continue" | "/team/invite/join";

/** On the second request of a click. It proves nothing: anyone can set it, and the link
 * then works at once. */
const MARKER = "again";

/**
 * A sign-in link works once, and its click often comes after minutes in the inbox. If the
 * browser's connection has died by then, Chromium sends the request again by itself, POST
 * included, although the first one may have arrived and spent the link.
 *
 * So the first request only sends the browser back to the same address. It reads and
 * spends nothing, whatever the link is, and can arrive any number of times. The request
 * that spends the link then normally follows on a connection that has just answered. A
 * connection lost during that second request can still waste the link. Null once the
 * marker is there. 307 repeats a POST with its body and Origin.
 */
export function signInHop(request: Request, path: SignInLinkPath) {
  const { search, searchParams } = new URL(request.url);
  if (searchParams.has(MARKER)) return null;
  const location = `${path}${search ? `${search}&` : "?"}${MARKER}=1`;
  return new Response(null, {
    status: 307,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}
