import { NextResponse, type NextRequest } from "next/server";

import { retiredMemberFeed } from "./feeds/retired";
import { contentGapDestination } from "./routing/legacy-redirects";
import { isLegacyShortLinkPath, legacyShortLinkGone } from "./routing/legacy-short-links";
import { EGGHEAD_ORIGIN, isRailsHost, railsHostRoute } from "./routing/rails-host";

const PRIVATE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export function proxy(request: NextRequest) {
  // Use Host, not a client-supplied X-Forwarded-Host. This must match the host
  // condition in next.config.ts; platform ingress must preserve Host.
  if (!isRailsHost(request)) {
    const destination = contentGapDestination(request.nextUrl.pathname);
    if (
      destination &&
      (request.method === "GET" || request.method === "HEAD") &&
      !request.headers.has("next-action")
    ) {
      // Drop old query strings rather than copying tokens or stale filters to
      // the fallback page. Never turn a POST/server action into a home redirect.
      return NextResponse.redirect(new URL(destination, EGGHEAD_ORIGIN), {
        status: 307,
        headers: PRIVATE_HEADERS,
      });
    }
    return NextResponse.next();
  }

  const route = railsHostRoute(request.nextUrl.pathname);
  const isHead = request.method === "HEAD";
  if (route.kind === "retire") {
    if (route.reason === "member-feed") return retiredMemberFeed();
    const message =
      route.reason === "magic-link"
        ? "This sign-in link no longer works. Request a new link at https://egghead.io/login.\n"
        : "This legacy egghead endpoint is gone.\n";
    return new Response(isHead ? null : message, { status: 410, headers: PRIVATE_HEADERS });
  }
  if (route.kind === "pending-saml" || route.kind === "unmapped") {
    // The private edge resolver owns hits. A short link that reaches origin
    // has no approved target here; never send it to the homepage.
    if (isLegacyShortLinkPath(request.nextUrl.pathname)) return legacyShortLinkGone();
    return new Response(null, { status: 404, headers: PRIVATE_HEADERS });
  }
  if (request.method !== "GET" && !isHead) {
    return new Response(null, {
      status: 405,
      headers: { ...PRIVATE_HEADERS, allow: "GET, HEAD" },
    });
  }
  if (route.kind === "redirect") {
    return NextResponse.redirect(route.location, { status: 301, headers: PRIVATE_HEADERS });
  }
  return route.path === request.nextUrl.pathname
    ? NextResponse.next()
    : NextResponse.rewrite(new URL(route.path, request.url));
}

export const config = {
  matcher: [
    { source: "/:path*", has: [{ type: "host", value: "app\\.egghead\\.io" }] },
    "/((?!api(?:/|$)|_next(?:/|$)).*)",
  ],
};
