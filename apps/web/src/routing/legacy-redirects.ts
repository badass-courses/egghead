// Legacy egghead.io URL table for the domain flip.
//
// One table, two outcomes:
// - LEGACY_REDIRECTS: the old URL moves to a CourseBuilder URL (308).
// - RETIRED_ROUTES: the old URL is deliberately gone. A beforeFiles rewrite
//   sends it to /api/retired/<id>, which answers 410 for every method.
//   The reason lives here for reviewers and is never sent to callers.
//
// Order matters. Next checks every redirect before any rewrite, top to
// bottom, and the first match wins. Specific rules sit above the catch-alls
// they would otherwise hit, and catch-alls exclude retired paths.
// Every rule is pinned by a row in route-inventory.ts and asserted by
// apps/web/test/routing/route-parity.test.ts.

export type LegacyRedirect = {
  readonly id: string;
  readonly source: string;
  readonly destination: string;
  // A placeholder mapping that a later lane may replace with a real page.
  // It answers 307, which browsers do not cache forever; every other rule
  // answers 308.
  readonly temporary?: true;
};

export type RetiredRouteKind = "api" | "page";

export type RetiredRoute = {
  readonly id: string;
  readonly source: string;
  readonly kind: RetiredRouteKind;
  readonly reason: string;
};

import { FEED_RSS_SUFFIX_REWRITES } from "../feeds/rewrites";
import contentGaps from "./content-gap-redirects.json";
import { COURSE_HOME_LINKS } from "./course-home-links";
import { formerInstructorSlugPattern } from "./former-instructor-slugs";

const LAST_MISSING_PLAYLIST_SLUGS = [
  "manage-styles-in-react-with-styled-components",
  "build-an-elm-application-with-style-elements",
  "build-an-app-with-the-aws-cloud-development-kit",
  "getting-started-with-eleventy-53c2",
  "use-webpack-2-for-production-javascript-applications",
  "use-typescript-to-develop-react-applications",
] as const;

const lastMissingLessonForwards = [
  [
    "combine-deep-seek-r1-reasoning-with-gpt-3-5-turbo-for-the-cheapest-fastest-and-best-ai",
    "24oy1",
  ],
  ["configure-a-vite-react-type-script-application-on-a-basic-nitro-server", "17qxf"],
  ["let-ai-watch-your-screen-build-next-js-pages-with-ai-studios-stream-realtime", "5fcvt"],
  ["karabiner-rethinking-right-click-as-a-macro-command-center", "targ7"],
  ["easy-mcp-server-setup-in-cursor-ide-with-bundled-executables", "zrhl5"],
  [
    "automate-creating-a-local-react-project-git-hub-repository-and-live-hosted-demo-in-a-single-command",
    "e9esz",
  ],
  ["build-mcp-tools-using-project-context-for-custom-cursor-ide-automation", "ites0"],
] as const;

const lastMissingForwardRows = [
  ["/courses/manage-styles-in-react-with-styled-components", "/q?q=styled+components", 307],
  ["/playlists/manage-styles-in-react-with-styled-components", "/q?q=styled+components", 307],
  ["/courses/build-an-elm-application-with-style-elements", "/q/elm", 307],
  ["/playlists/build-an-elm-application-with-style-elements", "/q/elm", 307],
  ["/playlists/getting-started-with-eleventy-53c2", "/q/eleventy", 307],
  ["/courses/use-webpack-2-for-production-javascript-applications", "/q/webpack", 307],
  ["/playlists/use-webpack-2-for-production-javascript-applications", "/q/webpack", 307],
  ["/courses/use-typescript-to-develop-react-applications", "/q/typescript", 307],
  ["/playlists/use-typescript-to-develop-react-applications", "/q/typescript", 307],
  [
    "/courses/build-an-app-with-the-aws-cloud-development-kit",
    "/full-stack-typescript-with-aws-cloud-development-kit-v2-2daa5cf1",
    308,
  ],
  [
    "/playlists/build-an-app-with-the-aws-cloud-development-kit",
    "/full-stack-typescript-with-aws-cloud-development-kit-v2-2daa5cf1",
    308,
  ],
  [
    "/lessons/react-creating-a-d3-force-layout-in-react",
    "/creating-a-d3-force-layout-in-react-eba76101",
    308,
  ],
  ...lastMissingLessonForwards.flatMap(([slug, suffix]) => [
    [`/${slug}`, `/${slug}~${suffix}`, 308] as const,
    [`/lessons/${slug}`, `/${slug}~${suffix}`, 308] as const,
  ]),
] as const;

type LastMissingForward = {
  readonly destination: string;
  readonly status: 307 | 308;
};

const lastMissingForwards = new Map<string, LastMissingForward>(
  lastMissingForwardRows.map(([source, destination, status]) => [source, { destination, status }]),
);

export const LAST_MISSING_FORWARD_PATHS = lastMissingForwardRows.map(([source]) => source);

export function lastMissingForward(pathname: string): LastMissingForward | undefined {
  const normalized = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return lastMissingForwards.get(normalized);
}

// Finite public content gaps captured from the live sitemaps and 720h request
// paths on 2026-11-30. The public proxy uses this lookup after Next's existing
// redirects, but before generic content pages can return a 404. Keeping the
// census out of Next's redirect manifest avoids thousands of platform routes.
// These are temporary redirects: a future content import can remove an entry
// without fighting a browser's permanently cached redirect. Unknown URLs,
// API/auth/account routes, feeds, and writes keep their existing semantics.
export const CONTENT_GAP_REDIRECTS: readonly Pick<LegacyRedirect, "source" | "destination">[] = [
  ...contentGaps.home.map((source) => ({ source, destination: "/" })),
  ...Object.entries(contentGaps.targets).map(([source, destination]) => ({ source, destination })),
];

const contentGapRedirects = new Map<string, string>(
  CONTENT_GAP_REDIRECTS.map(({ source, destination }) => [source, destination] as const),
);

export function contentGapDestination(pathname: string): string | undefined {
  const path = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return contentGapRedirects.get(path);
}

// The proxy sends these, not a Next redirect: Next copies the whole query to
// the destination, and these are other sites.
export function courseHomeDestination(pathname: string): string | undefined {
  return COURSE_HOME_LINKS.get(pathname.endsWith("/") ? pathname.slice(0, -1) : pathname);
}

// Use the final lesson URL here. A root lesson slug can redirect again to its course.
const movedPages = new Map<string, string>([
  [
    "/create-interactive-ai-tools-with-claude-codes-askuserquestion~vlf9f",
    "/claude-code-is-a-platform-not-an-app~vlf9f",
  ],
  [
    "/create-a-table-component-with-shadcn-and-tanstack-table~tpbzo",
    "/headless-mobile-friendly-data-tables-with-tanstack-table-and-react~hrp4w/display-tabular-data-in-react-with-tanstack-table~tpbzo",
  ],
  [
    "/grab-and-open-urls~51odm",
    "/get-started-with-vimium~3t5f7/grab-and-open-urls-with-vimium~51odm",
  ],
  [
    "/write-a-proprety-based-check-with-type-script-and-fast-check~3cxqa",
    "/write-a-property-based-test-with-type-script-and-fast-check~3cxqa",
  ],
  [
    "/control-ai-claude-skills-output-with-examples~vuns3",
    "/the-essential-guide-to-claude-code-skills~7349k/control-claude-skills-output-with-references-and-examples~vuns3",
  ],
  [
    "/secure-your-skills-with-custom-pre-tool-hooks~dhqko",
    "/the-essential-guide-to-claude-code-skills~7349k/secure-your-claude-skills-with-custom-pre-tool-use-hooks~dhqko",
  ],
  ["/i/kent-c-dodds/atom.xml", "/i/kent-c-dodds/rss.xml"],
]);

export function movedPageDestination(pathname: string): string | undefined {
  const path = pathname.replaceAll(/%7e/gi, "~").toLowerCase();
  return movedPages.get(path.endsWith("/") ? path.slice(0, -1) : path);
}

export const RETIRED_ROUTE_HANDLER_PREFIX = "/api/retired";

// beforeFiles rewrites that serve content from another route (no 410). The
// owning lane keeps its list; this table composes them so one place decides
// the order and the parity test can check they never collide with a rule.
export type ContentRewrite = { readonly source: string; readonly destination: string };
export const CONTENT_REWRITES: readonly ContentRewrite[] = [
  // Rails feed routes took a .rss format suffix (src/feeds/rewrites.ts).
  ...FEED_RSS_SUFFIX_REWRITES,
];

// Leave these six paths to the proxy so they skip the old workshop slug and drop the query.
const pastWorkshops = "(?:claude-code(?:/boss)?|cursor(?:/team)?|codex|software-factory)";
const workshopId = `:id((?!${pastWorkshops}/?$)[^/]+)`;

export const LEGACY_REDIRECTS = [
  // Workshops: egghead-next served /workshop/<id>; CourseBuilder serves /workshops/<id>.
  { id: "live-events", source: "/live-events", destination: "/workshops" },
  { id: "workshop-index", source: "/workshop", destination: "/workshops" },
  { id: "workshop-email", source: "/workshop/email", destination: "/workshops" },
  {
    id: "workshop-subpage",
    source: `/workshop/${workshopId}/:page(boss|team)`,
    destination: "/workshops/:id",
  },
  { id: "workshop-thanks", source: "/workshop/:id/thanks", destination: "/workshops/:id/thanks" },
  { id: "workshop", source: `/workshop/${workshopId}`, destination: "/workshops/:id" },
  {
    // Any other /workshop/<id>/* path keeps its workshop id. Invoices,
    // power-user reference pages and their keyframe images stay separate.
    id: "workshop-fallback",
    source: `/workshop/:id((?!invoice(?:/|$)|${pastWorkshops}/?$)[^/]+)/:rest((?!invoice/|power-user(?:-reference)?(?:/|$)).+)`,
    destination: "/workshops/:id",
    temporary: true,
  },

  // Account surfaces collapse into /profile and /team.
  { id: "user", source: "/user", destination: "/profile" },
  { id: "user-membership", source: "/user/membership", destination: "/profile" },
  { id: "user-subscription", source: "/user/subscription", destination: "/profile" },
  { id: "user-profile", source: "/user/profile", destination: "/profile" },
  { id: "user-activity", source: "/user/activity", destination: "/profile/progress" },
  { id: "user-team", source: "/user/team", destination: "/team" },
  { id: "membership", source: "/membership", destination: "/profile" },
  { id: "instructor-dashboard", source: "/instructor", destination: "/profile" },
  { id: "update-billing", source: "/update_billing.html", destination: "/profile" },
  { id: "confirm", source: "/confirm", destination: "/profile" },
  { id: "confirm-membership", source: "/confirm/membership", destination: "/profile" },
  { id: "team-invite", source: "/team-invite/:token", destination: "/team/invite/:token" },
  { id: "team-rails", source: "/team/:rest((?!invite/).+)", destination: "/team" },
  { id: "managed-subscriptions", source: "/managed_subscriptions/:all*", destination: "/team" },
  { id: "egghead-for-teams", source: "/egghead-for-teams", destination: "/pricing" },
  { id: "pricing-email", source: "/pricing/email", destination: "/pricing" },

  // Joining: the old sign-up pages lead to the plans. /login only lets members in.
  { id: "signup", source: "/signup", destination: "/pricing" },
  // Native signup's own pages (/signup/checkout, /signup/thanks) are CourseBuilder routes.
  {
    id: "signup-topic",
    source: "/signup/:topic((?!(?:checkout|thanks)(?:/|$))[^/]+)",
    destination: "/pricing",
  },
  { id: "rails-sign-up", source: "/users/sign_up", destination: "/pricing" },
  // Sign-in: Auth.js owns /login; Rails' other account pages go there.
  { id: "rails-users", source: "/users/:all*", destination: "/login" },
  { id: "post-login-redirect", source: "/redirect", destination: "/" },

  // Discovery: topic, tag and instructor browsing becomes search.
  { id: "search", source: "/search", destination: "/q" },
  { id: "topics", source: "/topics", destination: "/q" },
  { id: "site-directory", source: "/site-directory", destination: "/q" },
  { id: "site-directory-tag", source: "/site-directory/:tag", destination: "/q/:tag" },
  { id: "browse-tag", source: "/browse/:context/:tag", destination: "/q/:tag" },
  { id: "browse", source: "/browse/:all*", destination: "/q" },
  // Instructor pages are search placeholders until an instructor page exists.
  { id: "instructors", source: "/instructors", destination: "/q", temporary: true },
  // Search finds an instructor by name, so an address that no longer spells the
  // name needs a rule. "kentcdodds" still does, so it has none.
  {
    id: "former-instructor-hiroko-nishimura",
    source: `/instructors/:former(${formerInstructorSlugPattern("hiroko-nishimura")})/:rest((?!feed(?:$|[./])).+)?`,
    destination: "/q?instructor=hiroko-nishimura",
    temporary: true,
  },
  {
    id: "former-instructor-resources-hiroko-nishimura",
    source: `/q/resources-by-:former(${formerInstructorSlugPattern("hiroko-nishimura")})`,
    destination: "/q?instructor=hiroko-nishimura",
  },
  {
    id: "former-instructor-topic-hiroko-nishimura",
    source: `/q/:topic([^/]+?)-resources-by-:former(${formerInstructorSlugPattern("hiroko-nishimura")})`,
    destination: "/q?q=:topic&instructor=hiroko-nishimura",
  },
  {
    id: "former-instructor-matias-hernandez",
    source: `/instructors/:former(${formerInstructorSlugPattern("matias-hernandez")})/:rest((?!feed(?:$|[./])).+)?`,
    destination: "/q?instructor=matias-hernandez",
    temporary: true,
  },
  {
    id: "former-instructor-resources-matias-hernandez",
    source: `/q/resources-by-:former(${formerInstructorSlugPattern("matias-hernandez")})`,
    destination: "/q?instructor=matias-hernandez",
  },
  {
    id: "former-instructor-topic-matias-hernandez",
    source: `/q/:topic([^/]+?)-resources-by-:former(${formerInstructorSlugPattern("matias-hernandez")})`,
    destination: "/q?q=:topic&instructor=matias-hernandez",
  },
  {
    id: "instructor",
    source: "/instructors/:instructor",
    destination: "/q?instructor=:instructor",
    temporary: true,
  },
  {
    // /instructors/:id/feed is left for the feeds lane.
    id: "instructor-rails-subpage",
    source: "/instructors/:instructor/:rest((?!feed(?:$|[./])).+)",
    destination: "/q?instructor=:instructor",
    temporary: true,
  },
  {
    id: "search-resources-by-instructor",
    source: "/q/resources-by-:instructor",
    destination: "/q?instructor=:instructor",
  },
  {
    id: "search-topic-resources-by-instructor",
    source: "/q/:topic([^/]+?)-resources-by-:instructor",
    destination: "/q?q=:topic&instructor=:instructor",
  },
  { id: "guides-index", source: "/guides", destination: "/q" },
  {
    id: "newsletter-ai-dev-essentials",
    source: "/newsletters/ai-dev-essentials",
    destination: "/blog",
  },

  // egghead-next learnRoutes, pointed at the slugs CourseBuilder serves.
  // egghead-next sent these to unsuffixed slugs that already 404 on egghead.io.
  {
    id: "learn-sanity-content-modeling",
    source: "/learn/data/egghead-content-modeling-with-santity-io",
    destination: "/content-modeling-and-data-design-with-sanity-io~cm479",
  },
  {
    id: "learn-tailwind-dark-mode",
    source: "/learn/next/tailwindcss-dark-mode-nextjs-typography-prose",
    destination: "/tailwind-css-dark-mode-in-next-js-with-tailwind-typography-prose-classes~0j6ia",
  },
  {
    id: "learn-codemods",
    source: "/learn/javascript/codemods-with-babel-plugins",
    destination: "/codemods-with-babel-plugins~ee7xa",
  },
  {
    id: "learn-intersection-observer",
    source: "/learn/javascript/use-the-intersection-observer-api-for-analytics-events",
    destination: "/use-the-intersection-observer-api-for-analytics-events~fnet1",
  },
  {
    id: "learn-cypress-copy-paste",
    source: "/learn/javascript/handling-copy-and-paste-in-cypress",
    destination: "/handling-copy-and-paste-in-cypress~wf598",
  },
  {
    id: "learn-ecommerce-cms",
    source:
      "/learn/ecommerce/build-a-content-management-system-for-an-e-commerce-store-with-nextjs-and-sanity",
    destination:
      "/build-a-content-management-system-for-an-e-commerce-store-with-next-js-and-sanity~nmfzn",
  },
  {
    id: "learn-ecommerce-product-images",
    source: "/learn/ecommerce/product-images-that-dont-byte-with-the-nextjs-image-component",
    destination: "/product-images-that-dont-byte-with-the-next-js-image-component~b4nos",
  },
  {
    id: "learn-object-pool",
    source:
      "/learn/javascript/improve-performance-with-the-object-pool-design-pattern-in-javascript",
    destination: "/improve-performance-with-the-object-pool-design-pattern-in-java-script~6l53t",
  },
  {
    id: "learn-tailwind-selikoff",
    source: "/learn/tailwind/utility-css-with-tailwind-sam-selikoff",
    destination: "/utility-first-tailwind-css-with-sam-selikoff~lpj01",
  },
  {
    id: "learn-understanding-by-design",
    source: "/learn/understanding-by-design",
    destination: "/understanding-by-design-in-a-nutshell~ufwcf",
  },
  {
    id: "learn-performance-task-patterns",
    source: "/learn/understanding-by-design/performance-task-patterns",
    destination: "/performance-task-patterns~vkqe6",
  },
  {
    id: "blog-solid-signals",
    source: "/blog/manage-reactive-state-with-solid-js-signals",
    destination: "/manage-reactive-state-with-solid-js-signals~7gwxg",
  },
  // The other /learn pages were tag hubs and topic primers; search covers them.
  // Topic primers are search placeholders until topic pages exist.
  { id: "learn-topic", source: "/learn/:topic", destination: "/q/:topic", temporary: true },
  {
    id: "learn-topic-page",
    source: "/learn/:topic/:rest+",
    destination: "/q/:topic",
    temporary: true,
  },

  // Old project landing pages became courses.
  {
    id: "project-gatsby-blog",
    // Its course (build-a-developer-blog-with-gatsby-bd96) and lessons 404 on
    // egghead.io and are not in CourseBuilder.
    source: "/projects/build-a-developer-blog-with-gatsby",
    destination: "/q/gatsby",
  },
  {
    id: "project-css-grid",
    source: "/projects/build-modern-layouts-with-css-grid",
    destination: "/build-modern-layouts-with-css-grid-d3f5",
  },
  {
    id: "project-ecommerce-stripe",
    source: "/projects/create-an-ecommerce-store-with-next-js-and-stripe-checkout",
    destination: "/create-an-ecommerce-store-with-next-js-and-stripe-checkout-562c",
  },
  {
    id: "project-cloudflare-workers",
    source: "/projects/introduction-to-cloudflare-workers",
    destination: "/introduction-to-cloudflare-workers-5aa3",
  },
  {
    id: "project-vue-3",
    source: "/projects/the-beginner-s-guide-to-vue-3",
    destination: "/the-beginner-s-guide-to-vue-3-1c46da8b",
  },

  // Rails playlists and collections were course aliases in egghead-next.
  // /playlists/new is retired below, so the alias skips it.
  {
    id: "playlist",
    source:
      "/playlists/:slug((?!(?:new|" + LAST_MISSING_PLAYLIST_SLUGS.join("|") + ")(?:/)?$)[^/]+)",
    destination: "/courses/:slug",
  },
  { id: "collection", source: "/collections/:slug", destination: "/courses/:slug" },
  { id: "series", source: "/series/:slug", destination: "/courses/:slug" },
  { id: "rails-article-index", source: "/articles", destination: "/blog" },
  // Articles that were never imported go to related resources for now. The
  // open-source one was: it only has a new address.
  {
    id: "old-article-new-to-angularjs",
    source: "/articles/new-to-angularjs-start-learning-here",
    destination: "/q/angularjs",
    temporary: true,
  },
  {
    id: "old-article-coding-screencast",
    source: "/articles/recording-a-great-coding-screencast",
    destination: "/q?q=screencast",
    temporary: true,
  },
  {
    id: "old-article-angularjs-directive",
    source: "/articles/an-introduction-to-the-angularjs-directive-part-1",
    destination: "/q/angularjs",
    temporary: true,
  },
  {
    id: "old-article-react-flux",
    source: "/articles/gentle-introduction-to-the-react-flux-architecture",
    destination: "/q/flux",
    temporary: true,
  },
  {
    id: "old-article-angularjs-cheat-sheets",
    source:
      "/articles/angularjs-core-services-directive-definition-object-and-ui-router-cheat-sheets",
    destination: "/q/angularjs",
    temporary: true,
  },
  {
    id: "old-article-open-source",
    source: "/articles/get-started-contributing-to-javascript-open-source",
    destination: "/get-started-contributing-to-java-script-open-source~wxufb",
  },
  {
    id: "old-article-mastering-react",
    source: "/articles/mastering-react-on-egghead-io",
    destination: "/q/react",
    temporary: true,
  },
  {
    id: "old-article-callbags-rxjs",
    source: "/articles/comparing-callbags-to-rxjs-for-reactive-programming",
    destination: "/q/rxjs",
    temporary: true,
  },
  {
    id: "old-article-redux-sagas",
    source: "/articles/async-actions-with-redux-sagas",
    destination: "/q/redux",
    temporary: true,
  },
  {
    id: "old-article-what-is-state",
    source: "/articles/what-is-state-why-do-i-need-to-manage-it",
    destination: "/q?q=state+management",
    temporary: true,
  },
  // /articles/<slug> and any Rails subpage under it (edit, versions, ...).
  { id: "rails-article", source: "/articles/:slug/:rest*", destination: "/blog/:slug" },

  // Neither the old site nor this one had these, but visitors type them.
  { id: "contact-us", source: "/contact-us", destination: "/contact" },
  { id: "contactus", source: "/contactus", destination: "/contact" },

  { id: "sitemap-gz", source: "/sitemap.xml.gz", destination: "/sitemap.xml" },
] as const satisfies readonly LegacyRedirect[];

const BOOKMARKS = "VISION drops bookmarks; saved items are not migrated.";
const RAILS_TOOLING = "Rails-only staff or instructor tooling; Rails is switched off.";
const RAILS_API = "Rails API; Rails is switched off and CourseBuilder does not expose it.";
const NEXT_INTERNAL = "egghead-next internal endpoint; it leaves with egghead-next.";
const CIO_SIDE_EFFECT = "VISION drops page-load Customer.io side effects.";
const CAMPAIGN = "Legacy campaign or club landing page; VISION drops long-tail archive work.";

export const RETIRED_ROUTES = [
  { id: "bookmarks", source: "/bookmarks", kind: "page", reason: BOOKMARKS },
  { id: "user-bookmarks", source: "/user/bookmarks", kind: "page", reason: BOOKMARKS },
  {
    id: "guide",
    source: "/guides/:slug",
    kind: "page",
    reason: "CourseBuilder routing v2 retired the guide content family.",
  },
  {
    id: "twenty-days",
    source: "/20-days",
    kind: "page",
    reason: "Expired 2021 sale; egghead-next already returned 404.",
  },
  { id: "blank", source: "/blank", kind: "page", reason: "egghead-next layout test page." },
  {
    id: "migration-flags-proof",
    source: "/migration-flags-proof",
    kind: "page",
    reason: "egghead-next migration flag probe.",
  },
  { id: "blocked", source: "/blocked", kind: "page", reason: "egghead-next abuse block page." },
  { id: "ask", source: "/ask", kind: "page", reason: CAMPAIGN },
  {
    id: "answer-online-presence",
    source: "/answer/online-presence",
    kind: "page",
    reason: CAMPAIGN,
  },
  { id: "level-up", source: "/level-up", kind: "page", reason: CAMPAIGN },
  { id: "clubs", source: "/clubs/:rest*", kind: "page", reason: CAMPAIGN },
  {
    id: "developer-portfolio-foundations",
    source: "/developer-portfolio-foundations/:rest*",
    kind: "page",
    reason: CAMPAIGN,
  },
  {
    id: "own-your-online-presence",
    source: "/own-your-online-presence/:rest*",
    kind: "page",
    reason: CAMPAIGN,
  },
  { id: "portfolios", source: "/portfolios/:rest*", kind: "page", reason: CAMPAIGN },
  {
    id: "discord",
    source: "/discord/:rest*",
    kind: "page",
    reason:
      "Discord role linking ran through the Rails user and egghead-next; no CourseBuilder owner.",
  },
  {
    id: "rails-invite",
    source: "/invite/:all*",
    kind: "page",
    reason:
      "Rails team invite tokens do not exist in CourseBuilder. Team owners re-invite from /team.",
  },
  {
    id: "rails-oauth",
    source: "/oauth/:all*",
    kind: "page",
    reason: "Rails Doorkeeper OAuth provider; Auth.js replaces it.",
  },
  { id: "rails-production", source: "/production/:all*", kind: "page", reason: RAILS_TOOLING },
  {
    id: "rails-enhanced-transcripts",
    source: "/enhanced_transcripts/:all*",
    kind: "page",
    reason: "Rails transcript files; CourseBuilder lesson pages render transcripts.",
  },
  {
    id: "rails-lesson-uploads",
    source: "/lesson_uploads/:all*",
    kind: "page",
    reason: RAILS_TOOLING,
  },
  {
    id: "rails-lessons-new",
    source: "/lessons/:action(new|upload)",
    kind: "page",
    reason: RAILS_TOOLING,
  },
  { id: "rails-playlists-new", source: "/playlists/new", kind: "page", reason: RAILS_TOOLING },
  {
    // /playlists/:id/playlist_feed (and .rss/.xml variants) is left for the feeds lane.
    id: "rails-playlist-subpage",
    source: "/playlists/:title/:rest((?!playlist_feed(?:$|[./])).+)",
    kind: "page",
    reason: RAILS_TOOLING,
  },
  {
    id: "rails-podcast-subpage",
    source: "/podcasts/:title/:rest(.+)",
    kind: "page",
    reason: RAILS_TOOLING,
  },
  {
    id: "rails-watch",
    source: "/watch/:all*",
    kind: "page",
    reason: "Rails watch-page alias with no CourseBuilder equivalent.",
  },
  {
    id: "rails-koudoku",
    source: "/koudoku/:all*",
    kind: "page",
    reason: "Rails Koudoku subscription engine; Stripe and CourseBuilder replace it.",
  },
  { id: "rails-admin", source: "/admin/:all*", kind: "page", reason: RAILS_TOOLING },
  { id: "rails-api-v1", source: "/api/v1/:all*", kind: "api", reason: RAILS_API },
  { id: "rails-graphql", source: "/graphql", kind: "api", reason: RAILS_API },
  {
    id: "next-cio-subscriber",
    source: "/api/cio-subscriber",
    kind: "api",
    reason: CIO_SIDE_EFFECT,
  },
  { id: "next-cio-identify", source: "/api/cio/:all*", kind: "api", reason: CIO_SIDE_EFFECT },
  { id: "next-topic", source: "/api/topic", kind: "api", reason: CIO_SIDE_EFFECT },
  { id: "next-trpc", source: "/api/trpc/:all*", kind: "api", reason: NEXT_INTERNAL },
  {
    id: "next-pricing",
    source: "/api/pricing",
    kind: "api",
    reason: "egghead-next client pricing API; CourseBuilder renders /pricing on the server.",
  },
  {
    id: "next-users-current",
    source: "/api/users/:action(current|check-pro-status)",
    kind: "api",
    reason: "egghead-next proxy to Rails current-user; CourseBuilder serves /api/current-user.",
  },
  {
    id: "next-stripe-client",
    source: "/api/stripe/:action(checkout/session|billing/session|transaction)",
    kind: "api",
    reason: "egghead-next checkout client API; CourseBuilder checkout replaces it.",
  },
  { id: "next-cron", source: "/api/cron", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-feedback", source: "/api/feedback", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-workshop-quote", source: "/api/workshop-quote", kind: "api", reason: NEXT_INTERNAL },
  {
    id: "next-newsletter-subscribe",
    source: "/api/newsletter/subscribe",
    kind: "api",
    reason: NEXT_INTERNAL,
  },
  { id: "next-discord", source: "/api/discord", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-schedule", source: "/api/schedule", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-timeout", source: "/api/timeout", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-cors", source: "/api/cors", kind: "api", reason: NEXT_INTERNAL },
  { id: "next-auth-readback", source: "/api/auth-readback", kind: "api", reason: NEXT_INTERNAL },
  {
    id: "next-migration-flags",
    source: "/api/migration-flags/proof",
    kind: "api",
    reason: NEXT_INTERNAL,
  },
  {
    id: "next-vercel-flags",
    source: "/:prefix(api|\\.well-known)/vercel/flags",
    kind: "api",
    reason: NEXT_INTERNAL,
  },
  { id: "next-og-default", source: "/api/og/og-default", kind: "api", reason: NEXT_INTERNAL },
  {
    // egghead-next public/tags-sitemap-<n>.xml listed /q tag pages. The
    // CourseBuilder /sitemap.xml replaces them; a 410 tells crawlers to drop them.
    id: "next-tags-sitemap",
    source: "/tags-sitemap-:n(\\d+).xml",
    kind: "page",
    reason: "egghead-next tag sitemap; CourseBuilder publishes /sitemap.xml.",
  },
  {
    id: "next-bitmovin-assets",
    source: "/bitmovin/:file+",
    kind: "page",
    reason: "egghead-next Bitmovin player UI assets; CourseBuilder uses Mux.",
  },
  { id: "next-sign-s3", source: "/api/aws/sign-s3", kind: "api", reason: NEXT_INTERNAL },
  {
    id: "next-progress",
    source: "/api/progress",
    kind: "api",
    reason: "egghead-next progress proxy to Rails; CourseBuilder records progress natively.",
  },
  {
    id: "next-authed-bits",
    source: "/api/courses/:slug/authed-bits",
    kind: "api",
    reason: NEXT_INTERNAL,
  },
] as const satisfies readonly RetiredRoute[];

export type LegacyRedirectId = (typeof LEGACY_REDIRECTS)[number]["id"];
export type RetiredRouteId = (typeof RETIRED_ROUTES)[number]["id"];

const retiredRoutesById: ReadonlyMap<string, RetiredRoute> = new Map(
  RETIRED_ROUTES.map((route) => [route.id, route]),
);

export function retiredRouteById(id: string): RetiredRoute | undefined {
  return retiredRoutesById.get(id);
}

export function retiredRouteDestination(id: string) {
  return `${RETIRED_ROUTE_HANDLER_PREFIX}/${id}`;
}

// Never pass legacy IDs to a page. Next can include the original path and
// query in its server component payload even when the page ignores params.
// Only these exact paths are recovery links. Keep other workshops untouched.
const recoveryLinks = [
  { source: "(?:terms|privacy-policy|terms-of-service|terms-of-use)", to: "/privacy" },
  { source: "invoice(?:/.+)?", to: "/invoices" },
  { source: "transaction_receipt(?:/.+)?", to: "/invoices" },
  { source: "email-change-request(?:/.+)?", to: "/profile" },
  { source: "gifts(?:/(?!claim(?:/|$)).+)?", to: "/gifts/claim" },
  { source: `workshop/${pastWorkshops}`, to: "/workshops" },
  { source: "(?:invoices|workshop/(?:(?:claude-code|cursor)/)?invoice)/[^/]+", to: "/invoices" },
  { source: "gifts/claim/[^/]+", to: "/gifts/claim" },
  { source: "account-ownership-transfer/[^/]+", to: "/account-ownership-transfer" },
].map(({ source, to }) => ({ source, to, pattern: new RegExp(`^/${source}/?$`, "i") }));

const recoveryPages = [
  "/invoices",
  "/gifts/claim",
  "/account-ownership-transfer",
  "/pricing/forever",
  "/confirm/forever",
];

export function recoveryDestination(pathname: string, query: URLSearchParams, isFlight: boolean) {
  for (const { pattern, to } of recoveryLinks) {
    if (pattern.test(pathname)) return to;
  }
  const normalized = (pathname.endsWith("/") ? pathname.slice(0, -1) : pathname).toLowerCase();
  const page = recoveryPages.find((path) => path === normalized);
  if (!page) return null;
  if (pathname !== page) return page;
  if (isFlight && query.size === 1 && query.has("_rsc")) return null;
  return query.size ? page : null;
}

// Mail sent before the move links to these two pages, with the reader's contact
// ID in the query. The old app still does the work, on this host. A redirect in
// Next's config would run before the proxy and could not set the headers that
// keep the ID out of caches and referrers.
export const OLD_MAIL_ORIGIN = "https://beta.egghead.io";
const oldMailPages = ["unsubscribed", "confirmed"];
const oldMailPattern = new RegExp(`^/(${oldMailPages.join("|")})/?$`, "i");

// Mail about a workshop links to its invoice, which the old app still shows. It
// takes only this shape of ID (isChargeId in egghead-next) and sends every other
// address back to this site, so those must stay with the recovery links.
const oldInvoicePattern = /^\/(workshop\/(?:(?:claude-code|cursor)\/)?invoice)\/([^/]+)\/?$/i;
const chargeIdPattern = /^(?:ch|py)_[A-Za-z0-9]+$/;

/** The same page on the old app. `search` is passed on as it came, but an invoice has none. */
export function oldMailDestination(pathname: string, search: string) {
  const page = oldMailPattern.exec(pathname)?.[1]?.toLowerCase();
  if (page) return `${OLD_MAIL_ORIGIN}/${page}${search}`;
  const [, invoice, id] = oldInvoicePattern.exec(pathname) ?? [];
  if (!invoice || !id || !chargeIdPattern.test(id)) return null;
  return `${OLD_MAIL_ORIGIN}/${invoice.toLowerCase()}/${id}`;
}

// Keep the generic slash redirect after the specific legacy twins. It must
// never copy an ID or old query into a cached Location before the proxy runs.
// Next matches case-insensitively, so the proxy normalizes case siblings too.
const proxySlashPaths = [
  "forever",
  ...LAST_MISSING_FORWARD_PATHS.map((path) =>
    path.slice(1).replaceAll(".", "\\.").replaceAll("~", "(?:~|%7E)"),
  ),
  ...oldMailPages,
  ...Array.from(movedPages.keys(), (path) =>
    path.slice(1).replaceAll(".", "\\.").replaceAll("~", "(?:~|%7E)"),
  ),
  ...recoveryLinks.map(({ source }) => source),
  ...recoveryPages.map((path) => path.slice(1)),
].join("|");
export const TRAILING_SLASH_REDIRECT = {
  source: `/:path((?!(?:${proxySlashPaths})/$).+)/`,
  destination: "/:path",
} as const;

function nextRule(source: string, destination: string, temporary?: true) {
  return { source, destination, permanent: temporary !== true };
}

// Static Next redirects forward the entire incoming query. Team builds
// leave these two GET routes to the proxy so it can discard legacy secrets.
export function legacyPricingDestination(path: string, query: URLSearchParams) {
  const marketing = /^\/egghead-for-teams\/?$/i.test(path);
  if (!marketing && !/^\/pricing\/email\/?$/i.test(path)) return null;
  const quantities = [...query.getAll("quantity"), ...query.getAll("seats")];
  const quantity = quantities[0];
  const team =
    marketing || (quantities.length > 0 && !(quantities.length === 1 && quantity === "1"));
  const next = new URLSearchParams({ checkout: team ? "team" : "individual" });
  const plans = [
    ...query.getAll("plan"),
    ...query.getAll("interval"),
    ...query.getAll("priceId"),
    ...query.getAll("price"),
  ];
  const plan = plans[0]?.replace(/^egghead-pro-/, "");
  if (plans.length === 1 && (plan === "monthly" || plan === "quarterly" || plan === "annual"))
    next.set("plan", plan);
  else if (plans.length) next.set("plan", "");
  if (team && quantities.length)
    next.set(
      "quantity",
      quantities.length === 1 && quantity && /^\d{1,9}$/.test(quantity) ? quantity : "",
    );
  return "/pricing?" + next.toString();
}

export function legacyRedirectsForNextConfig() {
  const rules: readonly LegacyRedirect[] =
    process.env["EGGHEAD_TEAM_CHECKOUT_ENABLED"] === "1"
      ? LEGACY_REDIRECTS.filter(
          (rule) => rule.id !== "egghead-for-teams" && rule.id !== "pricing-email",
        )
      : LEGACY_REDIRECTS;
  return [
    ...rules.map((rule) => nextRule(`${rule.source}/`, rule.destination, rule.temporary)),
    nextRule(TRAILING_SLASH_REDIRECT.source, TRAILING_SLASH_REDIRECT.destination),
    ...rules.map((rule) => nextRule(rule.source, rule.destination, rule.temporary)),
  ];
}

// Everything next.config.ts puts in beforeFiles: retire rules, then content
// rewrites. route-parity.test.ts checks no content rewrite source is caught
// by a redirect or a retire rule.
export function beforeFilesRewritesForNextConfig() {
  return [
    ...retiredRouteRewritesForNextConfig(),
    ...CONTENT_REWRITES.map(({ source, destination }) => ({ source, destination })),
  ];
}

export function retiredRouteRewritesForNextConfig() {
  return RETIRED_ROUTES.map(({ id, source }) => ({
    source,
    destination: retiredRouteDestination(id),
  }));
}
