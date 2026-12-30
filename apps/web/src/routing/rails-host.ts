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
  ["/stories", "/success-stories"],
  ["/robots.txt", "/robots.txt"],
  ["/favicon.ico", "/favicon.ico"],
  ["/sitemap.xml", "/sitemap.xml"],
  ["/sitemap.xml.gz", "/sitemap.xml"],
  ["/video-sitemap.xml", "/sitemap.xml"],
  ["/profile", "/profile"],
  ["/membership", "/profile"],
  ["/subscription", "/profile"],
  ["/card", "/profile"],
  ["/favorites", "/profile"],
  ["/watch_later", "/profile"],
  ["/users/edit", "/profile"],
  ["/invoices", "/invoices"],
  ["/pricing", "/pricing"],
  ["/signup", "/pricing"],
  ["/course_passes/new", "/pricing"],
  ["/login", "/login"],
  ["/users/sign_in", "/login"],
  ["/users/sign_up", "/pricing"],
  ["/users/github_passthrough", "/login"],
  ["/users/password/new", "/login"],
  ["/users/password/edit", "/login"],
  ["/users/edit_password", "/login"],
  ["/users/confirmation", "/login"],
  ["/users/confirmation/new", "/login"],
  ["/users/unlock", "/login"],
  ["/users/unlock/new", "/login"],
  ["/users/auth/github", "/login"],
  ["/users/auth/github/callback", "/login"],
  ["/courses", "/courses"],
  ["/courses/for", "/courses"],
  ["/playlists", "/courses"],
  ["/series", "/courses"],
  ["/redux-1", "/courses/getting-started-with-redux"],
  ["/redux-2", "/courses/building-react-applications-with-idiomatic-redux"],
  ["/instructors", "/instructors"],
  ["/lessons", "/lessons"],
  ["/video", "/lessons"],
  ["/videos", "/lessons"],
  ["/articles", "/blog"],
  ["/search", "/q"],
  ["/browse", "/q"],
  ["/tags", "/q"],
  ["/community", "/q"],
  ["/technologies", "/q"],
  ["/talks", "/talks"],
]);

const PUBLIC_FEEDS = new Set(["/feed", "/feed.rss", "/lessons/feed", "/lessons/feed.rss"]);
const MEMBER_FEEDS =
  /^\/(?:lessons\/pro_feed|courses\/[^/]+\/course_feed|playlists\/[^/]+\/playlist_feed|instructors\/[^/]+\/feed)(?:\.rss)?$/;
// The button on Rails' own sign-in page posts to the bare address.
const LEGACY_MAGIC_LINK = /^\/token(?:\/[^/]+)?$/;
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
const UNSUBSCRIBE = /^\/(?:mailkick\/subscriptions\/.|unsubscribed\/?$)/;
const INVOICE = /^\/invoice(?:\/|$)/;
// Requests for payment and quotes were agreed by hand, so a person answers.
const OLD_OFFER = /^\/(?:ask$|pay\/|payment_requests\/|sales_quotes\/)/;
const SHORT_LINK = /^\/s\/[^/]+$/;
const PROFILE = /^\/users\/\d+$/;
const CONTENT_PAGE =
  /^\/(?:courses|playlists|series|lessons|instructors|articles|talks)\/[a-z0-9][a-z0-9_~-]*$/i;
const PODCAST_PAGE = /^\/podcasts\/(?!new$)[a-z0-9][a-z0-9_~-]*$/i;
// Pages under a content page that have no page here. Their content does. Old
// comment emails link to "mute", and this site has no comment threads.
const CONTENT_SUBPAGE =
  /^(\/(?:courses|playlists|lessons|articles|podcasts|talks|instructors)\/[a-z0-9][a-z0-9_~-]*)\/edit$|^(\/lessons\/[a-z0-9][a-z0-9_~-]*)\/comments\/\d+\/(?:un)?mute$/i;
const LESSON_EMBED = /^\/lessons\/[a-z0-9][a-z0-9_~-]*\/embed$/i;
const BROWSE = /^\/browse\/[a-z0-9_-]+(?:\/([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*))?$/i;
const TOPIC =
  /^\/(?:courses\/for|tags|technologies)\/([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*)(?:\/series)?$/i;
const COMMUNITY_PAGE = /^\/community\/[a-z0-9_-]+$/i;
const PRICING_PAGE = /^\/pricing\/[a-z0-9_-]+$/i;
const VIDEO_PAGE = /^\/videos?\/[a-z0-9_-]+$/i;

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
  if (OLD_MAIL.test(path) || OLD_OFFER.test(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/contact`, status: 307 };
  }
  if (INVOICE.test(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/invoices`, status: 307 };
  }
  if (SHORT_LINK.test(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/`, status: 307 };
  }
  if (isLegacyGiftPath(path)) {
    return { kind: "redirect", location: `${EGGHEAD_ORIGIN}/gifts/claim`, status: 307 };
  }
  if (PUBLIC_FEEDS.has(path)) return { kind: "serve-feed", path };
  if (path === "/podcasts" || PODCAST_PAGE.test(path)) {
    return { kind: "redirect", location: EGGHEAD_ORIGIN + path, status: 307 };
  }

  const subpage = CONTENT_SUBPAGE.exec(path);
  const content = subpage?.[1] ?? subpage?.[2];
  if (content) return railsHostRoute(content);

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

/**
 * Where an unsubscribe link in an old mail leads once this site has a page for it.
 * That page takes the contact and the topic. A "mailkick" link names nobody it could
 * read, so the page tells the reader how to write to us.
 *
 * Somebody's address could stand in a value. Then the whole query goes: without one of
 * two contacts the page would take the other, and without the topic it wouldn't ask.
 */
export function unsubscribeLocation(pathname: string, query: URLSearchParams): string | null {
  if (!UNSUBSCRIBE.test(pathname)) return null;
  const kept = new URLSearchParams();
  if (pathname.startsWith("/unsubscribed"))
    for (const name of ["cio_id", "from"])
      for (const value of query.getAll(name)) kept.append(name, value);
  const plain = [...kept.values()].every((value) => /^[A-Za-z0-9_-]+$/.test(value));
  return `${EGGHEAD_ORIGIN}/unsubscribed${plain && kept.size > 0 ? `?${kept}` : ""}`;
}

function canonicalPath(path: string): string | null {
  const exact = PAGE_REDIRECTS.get(path);
  if (exact) return exact;
  if (PROFILE.test(path)) return "/profile";
  if (CONTENT_PAGE.test(path) || LESSON_EMBED.test(path)) return path;
  if (PRICING_PAGE.test(path)) return "/pricing";
  if (VIDEO_PAGE.test(path)) return "/lessons";
  if (COMMUNITY_PAGE.test(path)) return "/q";
  const topic = TOPIC.exec(path) ?? BROWSE.exec(path);
  if (!topic) return null;
  return topic[1] ? `/q/${topic[1]}` : "/q";
}
