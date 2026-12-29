import { contentForward } from "./legacy-redirects";

export const RAILS_HOST = "app.egghead.io";
export const EGGHEAD_ORIGIN = "https://egghead.io";

export function isRailsHost(request: Request): boolean {
  return request.headers.get("host")?.split(":", 1)[0]?.toLowerCase() === RAILS_HOST;
}

// Next runs its canonical-site redirects before proxy.ts. Keep those rules
// off this host: some forward query strings, including old credentials.
export const RAILS_HOST_CONDITION = { type: "host", value: "app\\.egghead\\.io" } as const;

const PAGE_REDIRECTS = new Map([
  ["/", "/"],
  ["/about", "/"],
  ["/robots.txt", "/robots.txt"],
  ["/sitemap.xml", "/sitemap.xml"],
  ["/profile", "/profile"],
  ["/users/edit", "/profile"],
  ["/login", "/login"],
  ["/users/sign_in", "/login"],
  ["/users/sign_up", "/pricing"],
  ["/users/github_passthrough", "/login"],
  ["/users/password/new", "/login"],
  ["/users/password/edit", "/login"],
  ["/courses", "/courses"],
  ["/playlists", "/courses"],
  ["/instructors", "/instructors"],
  ["/lessons", "/lessons"],
  ["/articles", "/blog"],
  ["/search", "/q"],
  ["/browse", "/q"],
  ["/talks", "/talks"],
]);

const PUBLIC_FEEDS = new Set(["/feed", "/feed.rss", "/lessons/feed", "/lessons/feed.rss"]);
const MEMBER_FEEDS =
  /^\/(?:lessons\/pro_feed|courses\/[^/]+\/course_feed|playlists\/[^/]+\/playlist_feed|instructors\/[^/]+\/feed)(?:\.rss)?$/;
const LEGACY_MAGIC_LINK = /^\/token\/[^/]+$/;
const RETIRED_API = /^\/(?:oauth(?:\/|$)|api\/v1(?:\/|$)|graphql(?:\/|$)|current_user(?:\.json)?$)/;
const RETIRED_SAML =
  /^\/(?:saml-(?:login|consume|metadata)|saml_(?:sessions|certificates))(?:\/|$)/;
const WEBHOOKS = new Set([
  "/stripe_events",
  "/stripe_events.json",
  "/webhooks/stripe",
  "/cio_events/unsubscribe",
  "/kit/webhook",
]);
const KIT_EVENTS = /^\/(?:kcd_)?convertkit_events(?:\/|$)/;
const OLD_MAIL = /^\/(?:mailkick\/subscriptions\/|unsubscribed$|confirm\/)/;
const PROFILE = /^\/users\/\d+$/;
const CONTENT_PAGE =
  /^\/(?:courses|playlists|series|lessons|instructors|articles)\/[a-z0-9][a-z0-9_~-]*$/i;
const PODCAST_PAGE = /^\/podcasts\/(?!new$)[a-z0-9][a-z0-9_~-]*$/i;
const LESSON_EMBED = /^\/lessons\/[a-z0-9][a-z0-9_~-]*\/embed$/i;
const BROWSE = /^\/browse\/[a-z0-9_-]+(?:\/([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*))?$/i;

export function isLegacyGiftPath(path: string) {
  return path === "/gifts" || path.startsWith("/gifts/");
}

type RailsHostRoute =
  | { kind: "serve-feed"; path: string }
  | { kind: "redirect"; location: string; status: 301 | 307 | 308 }
  | { kind: "retire"; reason: "member-feed" | "magic-link" | "legacy-api" | "saml" }
  | { kind: "retry-webhook" }
  | { kind: "unmapped" };

export function railsHostRoute(pathname: string): RailsHostRoute {
  const path = pathname.replace(/\/$/, "") || "/";
  if (MEMBER_FEEDS.test(path)) return { kind: "retire", reason: "member-feed" };
  if (LEGACY_MAGIC_LINK.test(path)) return { kind: "retire", reason: "magic-link" };
  if (RETIRED_API.test(path)) return { kind: "retire", reason: "legacy-api" };
  if (RETIRED_SAML.test(path)) return { kind: "retire", reason: "saml" };
  if (WEBHOOKS.has(path) || KIT_EVENTS.test(path)) return { kind: "retry-webhook" };
  if (OLD_MAIL.test(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/contact`, status: 307 };
  }
  if (isLegacyGiftPath(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/gifts/claim`, status: 307 };
  }
  if (PUBLIC_FEEDS.has(path)) return { kind: "serve-feed", path };
  if (path === "/podcasts" || PODCAST_PAGE.test(path)) {
    return { kind: "redirect", location: EGGHEAD_ORIGIN + path, status: 307 };
  }

  const forward = contentForward(pathname);
  if (forward) {
    return {
      kind: "redirect",
      location: EGGHEAD_ORIGIN + forward.destination,
      status: forward.status,
    };
  }

  const target = canonicalPath(path);
  // No query-string relay, wildcard origin, or fallback to an app handler.
  return target === null
    ? { kind: "unmapped" }
    : { kind: "redirect", location: `${EGGHEAD_ORIGIN}${target}`, status: 301 };
}

function canonicalPath(path: string): string | null {
  const exact = PAGE_REDIRECTS.get(path);
  if (exact) return exact;
  if (PROFILE.test(path)) return "/profile";
  if (CONTENT_PAGE.test(path) || LESSON_EMBED.test(path)) return path;
  const browse = BROWSE.exec(path);
  if (!browse) return null;
  return browse[1] ? `/q/${browse[1]}` : "/q";
}
