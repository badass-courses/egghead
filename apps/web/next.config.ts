import type { NextConfig } from "next";

import {
  beforeFilesRewritesForNextConfig,
  legacyRedirectsForNextConfig,
} from "./src/routing/legacy-redirects";
import { RAILS_HOST_CONDITION } from "./src/routing/rails-host";

// Captured while Next builds the routes manifest, not from each request's env.
const noindex = process.env["EGGHEAD_NOINDEX"] ?? "";
if (noindex !== "" && noindex !== "1") {
  throw new Error("EGGHEAD_NOINDEX must be 1 or empty");
}

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Keep full prefetching for curriculum links with prefetch={true}.
  partialPrefetching: false,
  experimental: {
    // Next 16.5 joins every course or podcast that has a prebuilt page into one
    // route pattern when it builds for Vercel. Vercel refuses a pattern over
    // 4,096 characters, which is about 90 of them. Turned off, each course or
    // podcast gets its own routes, as on 16.2. Next 16.6 removes this setting
    // and always joins them, so that upgrade needs another answer first.
    // scripts/check-vercel-routes.ts measures the result after each build.
    collapseAdapterRoutes: false,
  },
  // Recovery redirects need both _rsc and the RSC header. Next strips both
  // before proxy.ts when it normalizes the request.
  skipProxyUrlNormalize: true,
  async headers() {
    return [
      ...(noindex === "1"
        ? [{ source: "/:path*", headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }] }]
        : []),
      // Cover login HTML/redirects as well as progressive and fetch actions.
      // Next already sets no-store for actions; keep page responses explicit.
      ...["/api/auth/:path*", "/login"].map((source) => ({
        source,
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "Pragma", value: "no-cache" },
        ],
      })),
      // A sign-in link and a continue-to-checkout link sent before have their secret in ?t=
      // too, for a button whose POST needs its Origin (the join link's note below).
      ...["/signin/link/:path*", "/signup/checkout"].map((source) => ({
        source,
        headers: [{ key: "Referrer-Policy", value: "strict-origin" }],
      })),
      // It says who is signed in, so no browser may keep it for after they sign out.
      {
        source: "/signin/link",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
      // A shared profile's address opens it, so it isn't sent on to other sites.
      // strict-origin for the reason below: a browser keeps this page's policy for the
      // pages opened from it.
      {
        source: "/profile/share/:path*",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
      // A workshop's invoice, in the same way, and never kept.
      ...["/workshop/invoice/:id", "/workshop/:course(claude-code|cursor)/invoice/:id"].map(
        (source) => ({
          source,
          headers: [
            { key: "Cache-Control", value: "private, no-store" },
            { key: "Referrer-Policy", value: "strict-origin" },
            { key: "X-Robots-Tag", value: "noindex, nofollow" },
          ],
        }),
      ),
      // An invitee's join link sent before has its single-use secret in ?t=.
      // strict-origin sends only the origin as Referer, never the path or
      // query, and keeps a real Origin on the join form's same-origin POST.
      // no-referrer would send Origin: null there, and the join route's
      // origin check would refuse every real browser (PR 225 r2 F1).
      {
        source: "/team/invite/:token/join",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
    ];
  },
  // legacyRedirectsForNextConfig() puts Next's trailing-slash redirect back
  // after one-hop trailing-slash twins of the legacy rules.
  skipTrailingSlashRedirect: true,
  // Legacy egghead.io URL table: src/routing/legacy-redirects.ts.
  // Inventory and contract test: src/routing/route-inventory.ts,
  // test/routing/route-parity.test.ts.
  async redirects() {
    return legacyRedirectsForNextConfig().map((rule) =>
      Object.assign(rule, { missing: [RAILS_HOST_CONDITION] }),
    );
  },
  async rewrites() {
    return {
      // Retire rules (410), then content rewrites such as the feeds' .rss suffixes.
      beforeFiles: beforeFilesRewritesForNextConfig(),
      afterFiles: [],
      fallback: [],
    };
  },
  images: {
    remotePatterns: [
      {
        hostname: "avatars.githubusercontent.com",
        protocol: "https",
      },
      {
        hostname: "d2eip9sf3oo6c2.cloudfront.net",
        protocol: "https",
      },
      {
        hostname: "gravatar.com",
        pathname: "/avatar/**",
        protocol: "https",
      },
      {
        hostname: "res.cloudinary.com",
        protocol: "https",
      },
      {
        hostname: "www.gravatar.com",
        pathname: "/avatar/**",
        protocol: "https",
      },
    ],
  },
  transpilePackages: ["@egghead/ui", "@egghead/workshops", "@egghead/workshop-catalog"],
};

export default nextConfig;
