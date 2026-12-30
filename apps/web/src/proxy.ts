import { NextResponse, type NextRequest } from "next/server";

import { retiredMemberFeed } from "./feeds/retired";
import { mailPagesEnabled } from "./marketing/page-enabled";
import {
  contentForward,
  contentGapDestination,
  courseHomeDestination,
  legacyPricingDestination,
  movedPageDestination,
  oldMailDestination,
  recoveryDestination,
} from "./routing/legacy-redirects";
import { isLegacyShortLinkPath, legacyShortLinkGone } from "./routing/legacy-short-links";
import { EGGHEAD_ORIGIN, isRailsHost, railsHostRoute } from "./routing/rails-host";
import { replacedLessonDestination } from "./routing/replaced-lessons";
import { workshopInvoicePath } from "./workshops/invoice-address";

const PRIVATE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export function proxy(request: NextRequest) {
  // Use Host, not a client-supplied X-Forwarded-Host. This must match the host
  // condition in next.config.ts; platform ingress must preserve Host.
  if (!isRailsHost(request)) {
    const pathname = request.nextUrl.pathname;
    const oldMail = oldMailDestination(pathname, request.nextUrl.search);
    if (oldMail) {
      if (mailPagesEnabled() && (request.method === "GET" || request.method === "HEAD")) {
        // A native form needs Origin. Only the origin may leave this page.
        const headers = {
          ...PRIVATE_HEADERS,
          "referrer-policy": "strict-origin",
          "x-robots-tag": "noindex, nofollow",
        };
        const page = new URL(oldMail).pathname;
        return page === pathname
          ? NextResponse.next({ headers })
          : NextResponse.redirect(new URL(page + request.nextUrl.search, EGGHEAD_ORIGIN), {
              status: 307,
              headers,
            });
      }
      return request.method === "GET" || request.method === "HEAD"
        ? NextResponse.redirect(oldMail, {
            status: 307,
            headers: { ...PRIVATE_HEADERS, "x-robots-tag": "noindex, nofollow" },
          })
        : new Response(null, {
            status: 405,
            headers: { ...PRIVATE_HEADERS, allow: "GET, HEAD" },
          });
    }
    const invoice = workshopInvoicePath(pathname);
    if (invoice) {
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, {
          status: 405,
          headers: { ...PRIVATE_HEADERS, allow: "GET, HEAD" },
        });
      const query = request.nextUrl.searchParams;
      const ownRequest =
        request.headers.get("rsc") === "1" && query.size === 1 && query.has("_rsc");
      if (pathname === invoice && (query.size === 0 || ownRequest)) return NextResponse.next();
      return NextResponse.redirect(
        new URL(invoice, process.env["NEXT_PUBLIC_APP_URL"] || EGGHEAD_ORIGIN),
        {
          status: 307,
          headers: { ...PRIVATE_HEADERS, "x-robots-tag": "noindex, nofollow" },
        },
      );
    }
    const publicRead =
      (request.method === "GET" || request.method === "HEAD") &&
      !request.headers.has("next-action");
    if (publicRead) {
      const isFlight = request.headers.get("rsc") === "1";
      const recovery = recoveryDestination(pathname, request.nextUrl.searchParams, isFlight);
      if (recovery) {
        return NextResponse.redirect(
          new URL(recovery, process.env["NEXT_PUBLIC_APP_URL"] || EGGHEAD_ORIGIN),
          {
            status: 307,
            headers: { ...PRIVATE_HEADERS, "x-robots-tag": "noindex, nofollow" },
          },
        );
      }
    }
    // Next matches custom redirects case-insensitively, including the slash
    // rule's pricing exemption. Only the exact lowercase path belongs to the
    // map; its case siblings must retain ordinary slash stripping instead.
    if (publicRead && pathname !== "/forever/" && pathname.toLowerCase() === "/forever/") {
      const target = new URL(pathname.slice(0, -1), EGGHEAD_ORIGIN);
      target.search = request.nextUrl.search;
      return NextResponse.redirect(target, { status: 308, headers: PRIVATE_HEADERS });
    }
    if (publicRead && process.env["EGGHEAD_TEAM_CHECKOUT_ENABLED"] === "1") {
      const pricing = legacyPricingDestination(pathname, request.nextUrl.searchParams);
      if (pricing)
        return NextResponse.redirect(new URL(pricing, request.url), {
          status: 307,
          headers: PRIVATE_HEADERS,
        });
    }
    const forward = publicRead && contentForward(pathname);
    if (forward) {
      const target = new URL(forward.destination, EGGHEAD_ORIGIN);
      if (target.search) {
        const fixedKeys = new Set(target.searchParams.keys());
        for (const [key, value] of request.nextUrl.searchParams) {
          if (!fixedKeys.has(key)) target.searchParams.append(key, value);
        }
      } else {
        target.search = request.nextUrl.search;
      }
      return NextResponse.redirect(target, { status: forward.status, headers: PRIVATE_HEADERS });
    }
    const permanent =
      courseHomeDestination(pathname) ??
      movedPageDestination(pathname) ??
      replacedLessonDestination(pathname);
    if (permanent && publicRead) {
      return NextResponse.redirect(new URL(permanent, EGGHEAD_ORIGIN), {
        status: 308,
        headers: PRIVATE_HEADERS,
      });
    }
    const destination = contentGapDestination(pathname);
    if (destination && publicRead) {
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
  if (route.kind === "retry-webhook") {
    // This host never processes deliveries. Ask the sender to retry.
    return new Response(null, {
      status: 503,
      headers: { ...PRIVATE_HEADERS, "retry-after": "300" },
    });
  }
  if (route.kind === "unmapped") {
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
    return NextResponse.redirect(route.location, {
      status: route.status,
      headers: PRIVATE_HEADERS,
    });
  }
  return route.path === request.nextUrl.pathname && !request.nextUrl.search
    ? NextResponse.next()
    : NextResponse.rewrite(new URL(route.path, request.url));
}

export const config = {
  matcher: [
    { source: "/:path*", has: [{ type: "host", value: "app\\.egghead\\.io" }] },
    "/((?!api(?:/|$)|_next(?:/|$)).*)",
  ],
};
