// Switch A outage rehearsal. Only synthetic rows cross the Auth.js, MySQL and
// payment boundaries. Install before importing web, including module initializers.
import { expectHeld } from "./held-order";
import {
  hostedMembershipCheckout,
  hostedTeamCheckout,
  membershipCustomerMetadata,
} from "@egghead/core/membership-offer";
import { verifyPaymentDiscount } from "@egghead/discounts/catalog";
import { startNativeSignup, startSubscriptionCheckout } from "../../src/app/pricing/actions";
import * as tables from "../../src/db/schema";
import { nativeSignupIntents } from "../../src/db/native-signup-intents";
import { isMembershipApex } from "../../src/membership-host";
import * as policy from "../../src/subscriptions/write-policy";
import {
  teamCheckoutRequest,
  type builderCheckout,
  type builderTeamCheckout,
} from "../../src/subscriptions/builder-payments";
import { fulfillMembershipCheckout } from "../../src/subscriptions/checkout-fulfillment";
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import { fulfillTeamCheckout } from "../../src/subscriptions/team-checkout-store";
import { personalOrgId } from "../../src/subscriptions/team-attempt-store";
import { teamEvidence } from "../../src/subscriptions/team-fulfillment";
import {
  reconcileBilling,
  subscriptionBeneficiaries,
  subscriptionStateSchema,
  type SubscriptionSnapshot,
} from "../../src/subscriptions/lifecycle";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { existsSync } from "node:fs";
import { NextRequest } from "next/server";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import nextConfig from "../../next.config";
import { proxy } from "../../src/proxy";
import * as retired from "../../src/app/api/retired/[rule]/route";
import { GET as currentUser } from "../../src/app/api/current-user/route";
import { GET as navAccount } from "../../src/app/api/nav-account/route";
import Course from "../../src/app/[slug]/page";
import Lesson, { generateMetadata as lessonMetadata } from "../../src/app/[slug]/[entry]/page";
import Embed, { generateMetadata as embedMetadata } from "../../src/app/lessons/[slug]/embed/page";
import Search from "../../src/app/q/[[...all]]/page";
import Courses from "../../src/app/courses/page";
import Talks from "../../src/app/talks/page";
import Invite from "../../src/app/team/invite/[token]/page";
import Team from "../../src/app/team/page";
import Login from "../../src/app/login/page";
import Pricing from "../../src/app/pricing/page";
import { reviewSignupLink } from "../../src/app/signup/checkout/review-action";
import { linkCodeIn } from "../../src/signup/link-code";
import type { OutboundEmail } from "../../src/coursebuilder/email-delivery";
import {
  resolveSignupRoute,
  resolvePaidSignupRoute,
  type SignupRouteReaders,
} from "../../src/signup/signup-route";

const offline = await vi.hoisted(async () => {
  const { Socket } = await import("node:net");
  const env = process.env;
  const attempts: string[] = [];
  function block(kind: string): never {
    attempts.push(kind);
    throw new Error("Offline exit test blocked " + kind);
  }
  // Block every host, including raw driver TCP and HTTP clients that bypass fetch.
  const socket = vi.spyOn(Socket.prototype, "connect").mockImplementation(() => block("socket"));
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => block("fetch"));
  const forbidden =
    /RAILS|POSTGRES|^PG(?:HOST|PORT|DATABASE|USER|PASSWORD)|EGGHEAD_(?:API|GRAPHQL|OAUTH)/i;
  process.env = new Proxy(env, {
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
    get(target, key) {
      if (typeof key === "string" && forbidden.test(key)) block("legacy environment");
      return Reflect.get(target, key);
    },
    has(target, key) {
      if (typeof key === "string" && forbidden.test(key)) block("legacy environment");
      return Reflect.has(target, key);
    },
  });
  return {
    attempts,
    restore() {
      socket.mockRestore();
      fetch.mockRestore();
      process.env = env;
    },
  };
});

// Stripe search has not indexed the address yet: pinned empty for one test.
function searchFindsNothing() {
  const customers = ports.services().payments.stripe.customers;
  const search = customers.search;
  customers.search = empty;
  onTestFinished(() => {
    customers.search = search;
  });
}

const customerIds = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: prefix + index }));

// A swallowed fallback is still a failed outage test.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(offline.attempts).toEqual([]);
});
afterAll(() => {
  offline.restore();
  process.stdout.write(
    "Offline scope only. Open Switch A work includes production roster writes, discounted guest signup, automatic lesson return, gift claims and invoices. Switch B still needs Builder OAuth, sync and job isolation.\n",
  );
  expect(offline.attempts).toEqual([]);
});

const ports = vi.hoisted(() => ({
  auth: vi.fn(),
  execute: vi.fn(),
  database: vi.fn(),
  services: vi.fn(),
  products: vi.fn(),
  identity: vi.fn(),
  covered: vi.fn(),
  signup: vi.fn(),
  after: vi.fn<(task: () => Promise<void>) => void>(),
  mail: vi.fn<(message: OutboundEmail) => Promise<void>>(),
  individual: vi.fn(),
  team: vi.fn(),
}));
const discountRows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
vi.mock("../../src/app/team/actions", () => ({ acceptTeamInvite: vi.fn() }));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => true,
  isGithubAuthConfigured: () => false,
}));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInEmailAction: vi.fn() }));
vi.mock("next/cache", () => ({ io: async () => undefined, cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "egghead.io", origin: "https://egghead.io" }),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<object>()),
  after: ports.after,
  connection: async () => undefined,
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({}),
  redirect: (path: string) => {
    throw new Error("redirect " + path);
  },
}));
vi.mock("../../src/server/beta-auth-storage", () => ({
  createDeferredLoginOnlyStorage: () => ({}),
}));
vi.mock("../../src/coursebuilder/email-delivery", () => ({ sendEmail: ports.mail }));
vi.mock("../../src/server/auth", () => ({ auth: ports.auth }));
vi.mock("../../src/db/local-docker", () => ({
  getEggheadRuntime: () => "production",
  // No imported plan for any buyer here.
  getEggheadMysqlPool: () => ({ execute: async () => [[], []] }),
  createLocalMysqlConnection: async () => ({
    execute: ports.execute,
    query: ports.execute,
    end: async () => undefined,
  }),
}));
vi.mock("../../src/content/typesense", () => ({ isEggheadTypesenseSearchConfigured: () => false }));
vi.mock("../../src/progress/resource-progress", () => ({
  readCompletedResourceIdsForUser: async () => [],
}));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  readAnonymousCompletedLessonIds: async () => [],
  hasLessonsToSaveFor: async () => false,
}));
vi.mock("../../src/progress/lesson-progress-action", () => ({ setLessonCompletion: vi.fn() }));
// Keep unsigned player props visible in SSR output without loading the browser SDK.
vi.mock("../../src/content/lesson-mux-player", () => ({
  LessonMuxPlayer: (props: unknown) => JSON.stringify(props),
}));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead.io",
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: async () => null,
  hasLibraryAccess: ports.covered,
  hasImportedSubscriptionAccess: async () => false,
  hasUnreconciledCheckoutForUser: async () => false,
}));
vi.mock("../../src/access/evaluate", async (original) => ({
  ...(await original<object>()),
  evaluateContentAccessForUser: async ({ userId }: { userId: string }) => ({
    granted: await ports.covered(userId),
    entitlementTypes: [],
  }),
}));
vi.mock("../../src/subscriptions/billing", async (original) => ({
  ...(await original<object>()),
  getMemberBilling: async () => null,
}));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: async () => null,
  getOwnedTeamSubscription: async () => null,
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: ports.products,
  getActiveMembershipProduct: async () => ports.products()[0],
  membershipPrices: (product: { prices: unknown[] }) => product.prices,
  getMembershipServices: ports.services,
}));
vi.mock("../../src/signup/native-signup-runtime", () => ({
  nativeSignupStartAvailable: () => true,
  buyerHasHeldPayment: async () => false,
  signupIdentityHmac: async () => "fixture",
  runtimeSignupStartDeps: ports.signup,
}));
vi.mock("../../src/signup/signup-route", async (original) => ({
  ...(await original<object>()),
  mysqlSignupRouteReaders: ports.identity,
}));
vi.mock("../../src/db/adapter", () => ({ getEggheadDatabase: ports.database }));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: ports.database,
  getMembershipSqlClient: vi.fn(),
}));
vi.mock("../../src/access/erasure-suppression", () => ({
  runtimeSuppressionCheck: () => async () => false,
}));
vi.mock("../../src/subscriptions/alerts", async (original) => ({
  ...(await original<object>()),
  reportSubscriptionReceipt: vi.fn(),
}));
vi.mock("../../src/subscriptions/checkout-receipts", () => ({
  hasCheckoutReceipt: async () => false,
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: async () => ({ organization: ports.database().organization }),
}));
vi.mock("../../src/subscriptions/pilot", async (original) => ({
  ...(await original<object>()),
  membershipPortalConfiguration: vi.fn(),
}));
vi.mock("@egghead/core/egghead-catalogue", () => ({
  EGGHEAD_STRIPE_CATALOGUE: { products: ["prod_fixture"], prices: [] },
}));
vi.mock("../../src/subscriptions/builder-payments", async (original) => ({
  ...(await original<object>()),
  builderCheckout: ports.individual,
  builderTeamCheckout: ports.team,
}));

const apex = "https://egghead.io";
const now = Date.UTC(2026, 11, 20);
const buyer = { id: "buyer", email: "buyer@example.invalid" };
const course = {
  id: "course",
  type: "course",
  fields: {
    slug: "synthetic-course",
    title: "Synthetic course",
    state: "published",
    access: "pro",
  },
  createdAt: new Date(now),
  updatedAt: new Date(now),
};
const playback = (id: string) =>
  id === "pro-lesson" ? "PrivatePlaybackFixture" : "PublicPlaybackFixture";
const lessons = ["pro-lesson", "free-lesson"].map((id, position) => ({
  id,
  position,
  sectionId: null,
  resourceKind: "lesson",
  type: "lesson",
  createdAt: new Date(now),
  updatedAt: new Date(now),
  fields: {
    slug: id,
    title: id,
    state: "published",
    isProContent: position === 0,
    thumbnailUrl: "https://image.mux.com/" + playback(id) + "/thumbnail.png",
  },
}));

// The playback subquery also contains 'videoResource'. Count each statement once.
function videoRead(sql: string) {
  if (sql.includes("AS videoFields")) return "playback";
  // The transcript-only join also names the resource but cannot return playback fields.
  if (sql.includes("'videoResource'") && !sql.includes("AS transcript")) return "resource";
  return null;
}

function viewer(id: string | null, entitled: readonly string[] = []) {
  ports.auth.mockImplementation(async () =>
    id ? { user: { id, name: id, ...(id === buyer.id ? { email: buyer.email } : {}) } } : null,
  );
  ports.covered.mockImplementation(async (userId: string) => entitled.includes(userId));
  ports.execute.mockImplementation(async (sql: string, args: string[] = []) => {
    const [key = ""] = args;
    if (sql.includes("FROM egghead_Entitlement")) {
      expect(args).toEqual([id, id, id]);
      return [
        entitled.includes(key)
          ? [
              {
                entitlementType: "egghead_all_access_subscription",
                sourceType:
                  key === "gift"
                    ? "rails_gift"
                    : key === "team"
                      ? "rails_account_subscription"
                      : "stripe_subscription",
              },
            ]
          : [],
      ];
    }
    if (
      sql.startsWith("SHOW COLUMNS") ||
      sql.includes("AS transcript") ||
      sql.includes("FROM egghead_ContentContribution")
    )
      return [[]];
    if (sql.includes("COUNT(*) AS total")) return [[{ total: 1 }]];
    if (sql.includes("content-index:getContentIndex /talks"))
      return [
        [{ ...course, total: 1, fields: { slug: "synthetic-talk", title: "Synthetic talk" } }],
      ];
    if (
      sql.includes("FROM egghead_ContentResource course") ||
      sql.includes("FROM egghead_ContentResource resource")
    )
      return [[course]];
    if (sql.includes("AS resourceKind")) return [lessons];
    if (sql.includes("directLink.resourceOfId")) return [[course]];
    const lesson = lessons.find((row) => row.id === key);
    if (!lesson) throw new Error("Unexpected content query");
    const videoFields = {
      muxPlaybackId: playback(key),
      hlsUrl: "https://stream.mux.com/" + playback(key) + ".m3u8",
    };
    const read = videoRead(sql);
    if (read === "playback") return [[{ fields: lesson.fields, videoFields }]];
    if (read === "resource") return [[{ id: "video", type: "videoResource", fields: videoFields }]];
    if (sql.includes("FROM egghead_ContentResource lesson")) return [[lesson]];
    throw new Error("Unhandled lesson query");
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", "0");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", apex);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  viewer(null);
});

async function render(node: React.ReactNode) {
  const stream = await renderToReadableStream(node, {
    onError(error) {
      throw error;
    },
  });
  await stream.allReady;
  return (await new Response(stream).text()).replaceAll("<!-- -->", "");
}

function expectVideoReads(expected: ("resource" | "playback")[]) {
  const reads = ports.execute.mock.calls.map(([sql]) => videoRead(String(sql))).filter(Boolean);
  expect(reads).toEqual(expected);
  ports.execute.mockClear();
}

async function checkPlayback(entry: string, allowed: boolean) {
  ports.execute.mockClear();
  const page = { params: Promise.resolve({ slug: course.fields.slug, entry }) };
  const embed = { params: Promise.resolve({ slug: entry }) };
  // Each lesson load reads one resource for public details. Only an authorized
  // player may make the additional playback read, never either metadata path.
  const lesson = await Lesson(page);
  expectVideoReads(["resource"]);
  const embedded = await Embed(embed);
  expectVideoReads(["resource"]);
  // Include the data passed to each route's nested server and client components.
  expect(JSON.stringify([lesson.props, embedded.props])).not.toMatch(/PlaybackFixture|mux\.com/);
  const lessonHtml = await render(lesson);
  expectVideoReads(allowed ? ["playback"] : []);
  const embedHtml = await render(embedded);
  expectVideoReads(allowed ? ["playback"] : []);
  for (const output of [lessonHtml, embedHtml]) {
    if (allowed) {
      expect(output).toContain(playback(entry));
      expect(output).not.toContain('data-video-state="gated"');
    } else {
      expect(output).toContain('data-video-state="gated"');
      expect(output).not.toMatch(/PrivatePlaybackFixture|(?:stream|image)\.mux\.com/);
    }
  }
  expect(JSON.stringify(await lessonMetadata(page))).not.toMatch(/PlaybackFixture|mux\.com/);
  expectVideoReads(["resource"]);
  expect(JSON.stringify(await embedMetadata(embed))).not.toMatch(/PlaybackFixture|mux\.com/);
  expectVideoReads(["resource"]);
  return lessonHtml;
}

describe("Rails offline · CourseBuilder sessions and content", () => {
  for (const id of ["paid", "team", "gift", "free", null]) {
    it((id ?? "anonymous") + " sees the correct account, catalog, lessons and embeds", async () => {
      const paid = id === "paid" || id === "team" || id === "gift";
      viewer(id, ["paid", "team", "gift"]);
      const response = await currentUser(new Request(apex + "/api/current-user"));
      expect(response.status).toBe(200);
      const answer = await response.json();
      expect(answer).toMatchObject({
        requestTimeRailsFallback: false,
        user: id
          ? {
              id: expect.stringMatching(/^[0-9a-f]{16}$/),
              identitySource: "coursebuilder-authjs",
              access: { granted: paid },
            }
          : null,
      });
      const { user } = answer;
      const nav = await navAccount();
      expect(nav.status).toBe(200);
      expect(nav.headers.get("cache-control")).toContain("no-store");
      // The same key as in the answer above, and never the account's own id.
      expect(await nav.json()).toEqual({
        displayName: id,
        hasProSubscription: paid,
        accountKey: user?.id ?? null,
      });
      expect(user?.id).not.toBe(id);
      const overview = await render(
        await Course({ params: Promise.resolve({ slug: course.fields.slug }) }),
      );
      expect(overview).toContain("/synthetic-course/pro-lesson");
      expect(overview).toContain("/synthetic-course/free-lesson");
      const search = await render(
        Search({
          params: Promise.resolve({ all: ["synthetic"] }),
          searchParams: Promise.resolve({}),
        }),
      );
      expect(search).toContain('data-search-results-count="1"');
      for (const html of [overview, search, await render(await Courses())]) {
        expect(html).toContain(course.fields.title);
        expect(html).not.toMatch(/PlaybackFixture|mux\.com/);
      }
      expect(await render(await Talks())).toContain("Synthetic talk");
      await checkPlayback("pro-lesson", paid);
      await checkPlayback("free-lesson", true);
    });
  }
});

async function route(path: string, method = "GET") {
  const url = apex + path;
  const headers = { host: "egghead.io" };
  const response = await unstable_getResponseFromNextConfig({ url, headers, nextConfig });
  if (response.headers.has("location")) return response;
  const proxied = proxy(new NextRequest(url, { method, headers }));
  if (!response.headers.has("x-middleware-rewrite")) return proxied;
  // Next config owns beforeFiles rewrites. The proxy must let this method reach them.
  expect(proxied.status).toBe(200);
  expect(proxied.headers.get("x-middleware-next")).toBe("1");
  return response;
}

describe("Classic links on egghead.io", () => {
  for (const [source, destination] of [
    ["/pricing", "/pricing"],
    ["/egghead-for-teams", "/pricing"],
    ["/user/subscription", "/profile"],
    ["/user/team", "/team"],
    ["/signup", "/pricing"],
    ["/signup/react", "/pricing"],
    ["/users/sign_up", "/pricing"],
    ["/confirm", "/profile"],
    ["/confirm/membership", "/profile"],
    ["/update_billing.html", "/profile"],
    ["/forever?old=1", "/pricing"],
    ["/forever/email", "/"],
    ["/pricing/email", "/pricing"],
    ["/user/membership", "/profile"],
    ["/managed_subscriptions/old", "/team"],
    ["/signup/checkout", "/signup/checkout"],
    ["/signup/thanks", "/signup/thanks"],
  ] as const) {
    it(source + " reaches " + destination + " in at most one hop", async () => {
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
      if (source !== destination) {
        const first = await route(source);
        expect([307, 308]).toContain(first.status);
        expect(first.headers.get("location")).toBe(apex + destination);
      }
      const last = await route(destination);
      expect(last.status).toBe(200);
      expect(last.headers.get("location")).toBeNull();
      expect(last.headers.get("x-middleware-rewrite")).toBeNull();
      const file = destination === "/" ? "" : destination;
      expect(existsSync(new URL("../../src/app" + file + "/page.tsx", import.meta.url))).toBe(true);
    });
  }
  it("a legacy invite lands on assisted recovery without a Rails lookup", async () => {
    const token = "00000000-0000-4000-8000-000000000001";
    const first = await route("/team-invite/" + token);
    expect(first.headers.get("location")).toBe(apex + "/team/invite/" + token);
    expect((await route("/team/invite/" + token)).headers.get("location")).toBeNull();
    const html = await render(
      Invite({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain("mailto:support@egghead.io");
    expect(ports.auth).not.toHaveBeenCalled();
  });
  it("signup reaches email login and a signed-in nonowner can find plans", async () => {
    const searchParams = Promise.resolve({});
    expect(await render(Login({ searchParams }))).toContain('type="email"');
    viewer("free");
    expect(await render(Team({ searchParams }))).toContain('href="/pricing"');
  });
  it.each(["/egghead-for-teams", "/pricing/email"])(
    "team build keeps %s plan and quantity and drops old query credentials",
    async (source) => {
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "1");
      const first = await route(source + "?quantity=5&priceId=egghead-pro-annual&token=discard");
      const target = "/pricing?checkout=team&plan=annual&quantity=5";
      expect(first.headers.get("location")).toBe(apex + target);
      expect((await route(target)).headers.get("location")).toBeNull();
    },
  );
  describe.each([
    "/graphql",
    "/api/v1/stripe/subscription",
    "/api/v1/stripe/session",
    "/api/pricing",
    "/api/users/current",
    "/api/users/check-pro-status",
    "/api/stripe/checkout/session",
    "/api/stripe/billing/session",
    "/api/stripe/transaction",
    "/koudoku/subscriptions",
  ])("%s", (path) => {
    it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)(
      "%s retires with 410",
      async (method) => {
        const result = await route(path, method);
        expect(result.headers.get("location")).toBeNull();
        const url = new URL(result.headers.get("x-middleware-rewrite") ?? apex);
        expect(url.pathname).toMatch(/^\/api\/retired\/[^/]+$/);
        const rule = url.pathname.slice("/api/retired/".length);
        const response = await retired[method](new Request(url, { method }), {
          params: Promise.resolve({ rule }),
        });
        expect(response.status).toBe(410);
        expect(response.headers.get("location")).toBeNull();
        expect(response.headers.get("x-egghead-retired-route")).toBe(rule);
      },
    );
  });
});

function readers(completedAt: number, existing = false): SignupRouteReaders {
  return {
    isSuppressed: async () => false,
    isLifted: async () => false,
    cbUserExists: async () => existing,
    isFormerAddress: async () => false,
    railsIdHeldByOtherCbUser: async () => false,
    legacyIndex: {
      newestCompletedRun: async () => ({ seq: 1, completedAt, keyFingerprint: "fixture" }),
      keyFingerprint: async () => "fixture",
      lookup: vi.fn(async () => []),
    },
  };
}

it("72h is the last eligible index. One millisecond later no buyer identity or payment link is issued", async () => {
  const input = { emailNormalized: buyer.email, now };
  const cutoff = now - 72 * 60 * 60 * 1000;
  const stale = readers(cutoff - 1);
  const issueCheckoutLink = vi.fn(async () => ({ kind: "issued" as const, linkToken: "fixture" }));
  sales();
  viewer(null);
  async function deliveredLink(data: SignupRouteReaders) {
    ports.signup.mockReturnValue({
      route: () => resolveSignupRoute(input, data),
      intentStoreReady: async () => true,
      identityHmac: async () => "fixture",
      hasHeldPayment: async () => false,
      classicSells: () => !isMembershipApex(),
      reserveSend: async () => true,
      allowEmail: async () => true,
      emailSent: async () => {},
      giveBackEmail: async () => {},
      liftHold: async () => async () => {},
      firstRequest: async () => true,
      issueCheckoutLink,
      existingUserId: async () => null,
      issueSignInLink: vi.fn(),
      now: () => new Date(now),
    });
    const form = new FormData();
    form.set("email", buyer.email);
    form.set("confirmed", "1");
    form.set("plan", "annual");
    ports.after.mockClear();
    ports.mail.mockClear();
    await expect(startNativeSignup(form)).rejects.toThrow("redirect /pricing/check-email");
    expect(ports.mail).not.toHaveBeenCalled();
    expect(ports.after).toHaveBeenCalledOnce();
    const task = ports.after.mock.calls[0]?.[0];
    if (!task) throw new Error("Missing deferred signup");
    await task();
    expect(ports.mail).toHaveBeenCalledOnce();
    const message = ports.mail.mock.calls[0]?.[0];
    const link = message?.text.match(/https:\/\/egghead\.io\/\S+/)?.[0];
    if (!link) throw new Error("Missing apex link");
    expect(message?.to).toBe(buyer.email);
    expect(message?.html).toContain(link.replaceAll("&", "&amp;"));
    return new URL(link);
  }
  await Promise.all(
    [resolveSignupRoute, resolvePaidSignupRoute].map(async (resolve) => {
      expect(await resolve(input, stale)).toEqual({ kind: "rails", reason: "index_unavailable" });
      expect(await resolve(input, readers(cutoff))).toEqual({ kind: "cb_new" });
    }),
  );
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const recovery = await deliveredLink(stale);
  expect(warned.mock.calls).toEqual([
    ['[egghead-subscriptions] warning=signup-held {"reason":"index_unavailable","team":"no"}'],
  ]);
  warned.mockRestore();
  // Rails can't sell any more, so the mail says to try again, and the page it
  // opens lets them.
  expect(recovery.href).toBe(apex + "/pricing");
  expect(ports.mail.mock.calls[0]?.[0]?.subject).toBe("egghead checkout isn't available right now");
  expect(await pricing()).toContain('id="native-signup-email"');
  expect(stale.legacyIndex.lookup).not.toHaveBeenCalled();
  expect(issueCheckoutLink).not.toHaveBeenCalled();
  const fresh = await deliveredLink(readers(cutoff));
  expect(fresh.href).toBe(apex + "/signup/checkout?plan=annual#t=fixture");
  const html = await render(
    await reviewSignupLink(linkCodeIn(fresh.hash), Object.fromEntries(fresh.searchParams)),
  );
  expect(checkoutForm(html).get("quotedCents")).toBe("15000");
  expect(issueCheckoutLink).toHaveBeenCalledOnce();
});

// Exercise production-only branches with inert values. No real Stripe client,
// database, platform token or mail sender is created.
const offer = {
  selection: "coupon:SAVE",
  coupon: "synthetic",
  interval: "annual",
  amount: { amountOffCents: 999 },
  duration: { kind: "once" },
  expiresAt: null,
};
const host = "fixture.connect.psdb.cloud/egghead";
const price = {
  id: "price_annual",
  product: "prod_fixture",
  livemode: true,
  active: true,
  type: "recurring",
  currency: "usd",
  unit_amount: null,
  transform_quantity: null,
  billing_scheme: "tiered",
  tiers_mode: "volume",
  recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
  tiers: [15000, 14200, 13500, 12700, 11200, 9700, 8200].map((unit_amount, i) => ({
    up_to: [4, 9, 29, 49, 79, 99, null][i],
    unit_amount,
  })),
};
const product = {
  id: "egghead-pro",
  name: "Pro",
  fields: {},
  prices: [
    {
      id: "egghead-pro-annual",
      productId: "egghead-pro",
      status: 1,
      unitAmount: 150,
      fields: {
        offer: { offered: true },
        stripe: {
          ...price,
          identifier: price.id,
          productIdentifier: price.product,
          supported: false,
          unitAmountMinor: null,
          recurring: { interval: "year", intervalCount: 1 },
        },
      },
    },
  ],
};
const customer = {
  id: "cus_fixture",
  email: buyer.email,
  metadata: membershipCustomerMetadata(buyer.id),
  livemode: true,
};
const mapping = {
  id: "mapping",
  userId: buyer.id,
  identifier: customer.id,
  status: 1,
  merchantAccountId: "merchant",
};
const session = {
  id: "cs_live_fixture",
  url: "https://checkout.stripe.com/synthetic",
  livemode: true,
  expires_at: now / 1000 + 1800,
};
const organizationId = personalOrgId(buyer.id);

function sales() {
  discountRows.current = [offer];
  for (const [key, value] of Object.entries({
    VERCEL_ENV: "production",
    VERCEL_PROJECT_NAME: "egghead-web",
    VERCEL_PROJECT_ID: "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC",
    DATABASE_URL: "mysql://reader:synthetic@" + host,
    AUTH_DATABASE_URL: "mysql://login:synthetic@" + host,
    SUBSCRIPTION_WRITER_DATABASE_URL: "mysql://writer:synthetic@" + host,
    SUBSCRIPTION_WRITER_USERNAME: "writer",
    EGGHEAD_SUBSCRIPTION_WRITER_ENABLED: "1",
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_WRITES_ENABLED: undefined,
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: product.id,
    EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
    EGGHEAD_PRO_PRODUCT: price.product,
    EGGHEAD_PRO_ANNUAL_PRICE: price.id,
    EGGHEAD_PRO_MONTHLY_PRICE: "price_monthly",
    EGGHEAD_PRO_QUARTERLY_PRICE: "price_quarterly",
    SUBSCRIPTION_STRIPE_READ_KEY: "rk_live_synthetic",
    SUBSCRIPTION_STRIPE_WEBHOOK_SECRET: "whsec_synthetic",
    SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_synthetic",
    SUBSCRIPTION_BUILDER_HMAC_KEY: "6".repeat(64),
    INNGEST_SIGNING_KEY: "synthetic",
    INNGEST_EVENT_KEY: "synthetic",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic",
    AUTH_SECRET: "synthetic",
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.invalid",
    INNGEST_DEV: undefined,
    INNGEST_BASE_URL: undefined,
    INNGEST_EVENT_API_BASE_URL: undefined,
    EGGHEAD_DB_READ_ONLY: undefined,
    EGGHEAD_LOCAL_MEMBERSHIP: undefined,
    EGGHEAD_RENEWAL_SEND_ENABLED: undefined,
  }))
    vi.stubEnv(key, value);
  viewer(buyer.id);
  ports.products.mockReturnValue([product]);
  ports.identity.mockImplementation(() => readers(Date.now(), true));
}

// One isolated buyer per test. The real reservation, checkout-row and replay
// code share these tables. This cannot prove MySQL locking or concurrency.
type Row = Record<string, unknown>;
const empty = async () => ({ data: [], has_more: false });
async function outage(): Promise<never> {
  throw new Error("synthetic outage");
}
const one = (row: Row) => ({ has_more: false, data: [row] });
function commerceStore(railsUserId: number | null = 1) {
  const organization = { id: organizationId, name: "egghead-personal:" + buyer.id, fields: {} };
  const subscriptions: Row[] = [];
  const rows = new Map<unknown, Row[]>([
    [tables.users, [{ ...buyer, verified: true, railsUserId }]],
    [tables.organization, [organization]],
    [
      tables.organizationMemberships,
      [
        {
          organizationId,
          userId: buyer.id,
          invitedById: buyer.id,
          role: "owner",
          active: true,
          linkActive: true,
          fields: {},
        },
      ],
    ],
    [
      tables.merchantProduct,
      [
        {
          id: "product",
          product: price.product,
          providerPrice: price.id,
          localPrice: "egghead-pro-annual",
          priceStatus: 1,
        },
      ],
    ],
    [tables.merchantCustomer, [mapping]],
    [tables.merchantSession, []],
    [tables.merchantSubscription, []],
    [tables.subscription, subscriptions],
    [nativeSignupIntents, []],
  ]);
  function table(key: unknown) {
    const values = rows.get(key);
    if (!values) throw new Error("Unexpected commerce table");
    return values;
  }
  const db = {
    organization,
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
    select: () => ({
      from: (key: unknown) => {
        const result = Object.assign([...table(key)], {
          innerJoin: () => result,
          where: () => result,
          limit: () => result,
          for: () => result,
        });
        return result;
      },
    }),
    insert: (key: unknown) => ({
      values: (value: Row) => {
        table(key).push(value);
        return { onDuplicateKeyUpdate: async () => undefined };
      },
    }),
    update: (key: unknown) => ({
      set: (values: Row) => ({
        where: async () => {
          const row = table(key)[0];
          if (!row) throw new Error("Missing fixture row");
          Object.assign(row, values);
        },
      }),
    }),
    query: {
      subscription: { findMany: async () => subscriptions },
      merchantCustomer: { findFirst: async () => mapping },
      merchantAccount: { findFirst: async () => ({ id: "merchant" }) },
    },
  };
  ports.database.mockReturnValue(db);
  const history = vi.fn(
    async (_query?: { customer: string }): Promise<{ data: Row[]; has_more: boolean }> => ({
      data: [],
      has_more: false,
    }),
  );
  const customers = vi.fn(
    async (_query?: { email: string }): Promise<{ data: Row[]; has_more: boolean }> => ({
      data: [],
      has_more: false,
    }),
  );
  const invoices = vi.fn(
    async (_query?: {
      customer: string;
      status: string;
    }): Promise<{
      data: Row[];
      has_more: boolean;
    }> => ({ data: [], has_more: false }),
  );
  const retrieve = vi.fn(
    async (id: string): Promise<Row> => (id === customer.id ? customer : { id, balance: 0 }),
  );
  ports.services.mockReturnValue({
    db,
    configuration: { live: true, productId: product.id },
    adapter: {
      getMerchantProductForProductId: async () => ({
        id: "product",
        identifier: price.product,
        productId: product.id,
        status: 1,
        merchantAccountId: "merchant",
      }),
      getMerchantPriceForPriceId: async () => ({
        identifier: price.id,
        priceId: "egghead-pro-annual",
        status: 1,
        merchantAccountId: "merchant",
        merchantProductId: "product",
      }),
      getMerchantCustomerForUserId: async () => mapping,
      createMerchantCustomer: vi.fn(),
    },
    payments: {
      stripe: {
        products: {
          retrieve: async () => ({
            id: price.product,
            active: true,
            livemode: true,
            metadata: { site: "egghead.io" },
          }),
        },
        prices: { retrieve: async () => price },
        customers: { retrieve, list: customers, search: empty },
        subscriptions: { list: history },
        invoices: { list: invoices },
        checkout: {
          sessions: {
            retrieve: async () => ({ ...session, customer: customer.id, status: "open" }),
          },
        },
      },
    },
  });
  return { subscriptions, history, table, customers, invoices, retrieve };
}

type Hosted = ReturnType<typeof hostedTeamCheckout> | ReturnType<typeof hostedMembershipCheckout>;
function simulateBuilder() {
  const orders = new Map<string, Hosted>();
  ports.individual.mockImplementation(async (input: Parameters<typeof builderCheckout>[0]) => {
    const { discount, ...request } = input;
    const terms = discount
      ? verifyPaymentDiscount(discount, "annual", input.country, process.env)
      : null;
    const hosted = hostedMembershipCheckout({
      ...request,
      token: input.attempt,
      productId: product.id,
      quantity: 1,
      origin: apex,
      live: true,
      ...(terms ? { discount: { coupon: terms.coupon, snapshot: JSON.stringify(terms) } } : {}),
    });
    orders.set(input.attempt, hosted);
    return session;
  });
  ports.team.mockImplementation(async (start: Parameters<typeof builderTeamCheckout>[0]) => {
    const input = teamCheckoutRequest(start);
    const { quote, orderKey } = input;
    const hosted = hostedTeamCheckout(
      { ...input, expiresAt: session.expires_at },
      customer.id,
      apex,
    );
    orders.set(start.attempt.pin.id, hosted);
    return {
      ...session,
      observation: {
        ...quote,
        orderKey,
        attemptId: start.attempt.pin.id,
        sessionId: session.id,
        status: "open",
        paymentStatus: "unpaid",
      },
    };
  });
  return orders;
}

function paidOrder(hosted: Hosted, seats: number, subtotal: number, total: number) {
  const discounted = total !== subtotal;
  const amounts = { amount_total: total, amount_subtotal: subtotal, currency: "usd" };
  const item = { quantity: seats, price };
  const period = { start: now / 1000, end: now / 1000 + 365 * 86400 };
  const subscription = {
    id: "sub_fixture",
    customer: customer.id,
    livemode: true,
    metadata: hosted.subscription_data.metadata,
    items: one(item),
    discounts: [],
    status: "active",
  };
  const invoice = {
    id: "invoice",
    customer: customer.id,
    subscription: subscription.id,
    billing_reason: "subscription_create",
    status: "paid",
    currency: "usd",
    livemode: true,
    subtotal,
    total,
    amount_paid: total,
    amount_remaining: 0,
    starting_balance: 0,
    ending_balance: 0,
    lines: one({ ...item, period, amount: total, currency: "usd" }),
    ...(discounted
      ? {
          discounts: [
            {
              id: "discount",
              promotion_code: null,
              subscription: subscription.id,
              end: null,
              coupon: {
                id: offer.coupon,
                livemode: true,
                amount_off: 999,
                currency: "usd",
                percent_off: null,
                duration: "once",
                duration_in_months: null,
              },
            },
          ],
          total_discount_amounts: [{ amount: 999, discount: "discount" }],
        }
      : {}),
  };
  const expanded = {
    ...hosted,
    ...amounts,
    id: session.id,
    status: "complete",
    payment_status: "paid",
    livemode: true,
    created: period.start,
    customer,
    subscription,
    invoice,
    line_items: one({ ...amounts, ...item, amount_discount: subtotal - total }),
    total_details: { amount_discount: subtotal - total, amount_tax: 0, amount_shipping: 0 },
  };
  const signed = {
    ...amounts,
    id: session.id,
    customer: customer.id,
    subscription: subscription.id,
    livemode: true,
    status: "complete",
    payment_status: "paid",
    metadata:
      seats > 1
        ? { egghead_team_evidence: teamEvidence({ ...expanded, invoice: invoice.id }) }
        : {},
  };
  const snapshot: SubscriptionSnapshot = {
    stripeCustomerId: customer.id,
    stripeSubscriptionId: subscription.id,
    seats,
    seatsReported: true,
    initialKind: seats > 1 ? "team" : "individual",
    status: "active",
    currentPeriodEnd: period.end,
    event: {
      id: "evt_fixture",
      kind: "checkout",
      createdAt: period.start,
      observedAt: period.start + 1,
    },
  };
  return { signed, expanded, snapshot };
}

function pricing(query: Record<string, string> = {}) {
  return render(Pricing({ searchParams: Promise.resolve(query) }));
}

function checkoutForm(html: string) {
  const form = new FormData();
  for (const [_, tag] of html.matchAll(/(<input [^>]*type="hidden"[^>]*>)/g)) {
    const name = tag?.match(/name="([^"]+)"/)?.[1];
    const value = tag?.match(/value="([^"]*)"/)?.[1];
    if (name && value) form.append(name, value);
  }
  return form;
}

describe("Apex checkout with synthetic Builder and Stripe responses", () => {
  beforeEach(() => {
    vi.setSystemTime(now);
    sales();
  });
  afterEach(() => vi.useRealTimers());
  it("keeps bare pricing usable, protects active and interrupted buyers and respects a sales pause", async () => {
    expect(await pricing()).toContain('name="quotedCents" value="15000"');
    viewer("paid", ["paid"]);
    const active = await pricing();
    expect(active).toContain("already has access");
    expect(active).not.toContain('name="quotedCents"');
    viewer(null);
    const interrupted = await pricing({ checkout: "individual", cancelled: "1" });
    expect(interrupted).toContain("/checkout/support");
    expect(interrupted).not.toContain('name="quotedCents"');
    const classic = await pricing({ checkout: "classic", plan: "annual" });
    expect(classic).not.toContain("checkout=classic");
    expect(classic).toContain("/login");
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    expect(await pricing()).toContain("New membership sales are paused");
  });
  it("a signed-in free learner can reach checkout from a gated lesson on the apex", async () => {
    expect(await checkPlayback("pro-lesson", false)).toContain(
      'href="/pricing?checkout=individual&amp;returnTo=%2Flessons%2Fpro-lesson"',
    );
    // Nothing on sale: they are signed in, so another sign-in wouldn't help them.
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    const paused = await checkPlayback("pro-lesson", false);
    expect(paused).toContain('<a data-access-cta="browse" href="/courses">Browse courses</a>');
    expect(paused).not.toContain('href="/login');
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
    viewer(null);
    expect(await checkPlayback("pro-lesson", false)).toContain(
      'href="/login?callbackUrl=%2Flessons%2Fpro-lesson"',
    );
  });
  it("keeps the lesson through live Builder checkout, cancellation and retry", async () => {
    commerceStore();
    const orders = simulateBuilder();
    const returnTo = "/lessons/pro-lesson";
    const form = checkoutForm(await pricing({ checkout: "individual", returnTo }));
    await expect(startSubscriptionCheckout(form)).rejects.toThrow("redirect " + session.url);
    expect(ports.individual).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ returnTo }));
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    expect(hosted.cancel_url).toBe(
      apex + "/pricing?checkout=individual&cancelled=1&returnTo=%2Flessons%2Fpro-lesson",
    );
    const retry = checkoutForm(
      await pricing(Object.fromEntries(new URL(hosted.cancel_url).searchParams)),
    );
    expect(retry.get("returnTo")).toBe(returnTo);
    await expect(startSubscriptionCheckout(retry)).rejects.toThrow("redirect " + session.url);
    expect(orders.size).toBe(1);
    expect(ports.individual).toHaveBeenLastCalledWith(expect.objectContaining({ returnTo }));
    expect(hosted.success_url).toBe(
      apex +
        "/thanks/subscription?session_id={CHECKOUT_SESSION_ID}&returnTo=%2Flessons%2Fpro-lesson",
    );
  });
  it.each(["https://example.invalid", "/lessons/pro-lesson?session_id=private"])(
    "drops a tampered return destination before live Builder checkout (%s)",
    async (value) => {
      commerceStore();
      simulateBuilder();
      const form = checkoutForm(await pricing({ checkout: "individual" }));
      form.set("returnTo", value);
      await expect(startSubscriptionCheckout(form)).rejects.toThrow("redirect " + session.url);
      expect(ports.individual).toHaveBeenCalledOnce();
      expect(ports.individual.mock.calls[0]?.[0]).not.toHaveProperty("returnTo");
    },
  );
  it("refuses an expired coupon without a full-price fallback", async () => {
    discountRows.current = [{ ...offer, expiresAt: now / 1000 - 1 }];
    const html = await pricing({ checkout: "individual", coupon: "SAVE" });
    expect(html).toContain("discount is unavailable");
    expect(html).not.toContain('name="quotedCents"');
  });
  it("Switch A gap · the actual production roster policy still blocks team purchases", async () => {
    expect(policy.teamWritesAllowed()).toBe(false);
    expect(await pricing({ checkout: "team" })).toContain("Team checkout is paused");
    const form = new FormData();
    form.set("checkout", "team");
    await expect(startSubscriptionCheckout(form)).rejects.toThrow(
      "redirect /pricing?checkout=team",
    );
    expect(ports.team).not.toHaveBeenCalled();
  });
  /** The signed-in checkout is refused for the buyer's Stripe history, and logs just that. */
  async function refusedForBilling(cause = "stripe-history") {
    const form = checkoutForm(await pricing());
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(startSubscriptionCheckout(form)).rejects.toThrow("billing-elsewhere");
      expect(warned.mock.calls).toEqual([
        [
          `[egghead-subscriptions] warning=checkout-refused {"reason":"billing-elsewhere","cause":"${cause}"}`,
        ],
      ]);
    } finally {
      warned.mockRestore();
    }
  }
  it("refuses a former payer with unresolved billing history", async () => {
    const store = commerceStore();
    store.history.mockResolvedValue({
      data: [
        {
          id: "previous",
          status: "canceled",
          metadata: {},
          items: {
            data: [{ price: { product: price.product, id: "price_old" } }],
            has_more: false,
          },
        },
      ],
      has_more: false,
    });
    await refusedForBilling();
    expect(ports.individual).not.toHaveBeenCalled();
  });

  // Lapsed Rails payers (returning-rails-payer-path-20261221): an ended plan
  // on the old Rails customer, nothing owed, and routing clears the address.
  const railsCustomer = "cus_rails";
  const endedRailsPlan = {
    id: "sub_rails_ended",
    status: "canceled",
    ended_at: now / 1000 - 86_400,
    customer: railsCustomer,
    metadata: {},
    items: { data: [{ price: { product: price.product, id: "price_rails" } }], has_more: false },
  };
  function lapsedReturner(plans: Row[] = [endedRailsPlan], railsUserId: number | null = 1) {
    const store = commerceStore(railsUserId);
    store.customers.mockResolvedValue({ data: [{ id: railsCustomer }], has_more: false });
    store.history.mockImplementation(async (query) => ({
      data: query?.customer === railsCustomer ? plans : [],
      has_more: false,
    }));
    // Every Stripe customer write the returner path could reach: none may run.
    const writes = { create: vi.fn(), update: vi.fn(), del: vi.fn() };
    Object.assign(ports.services().payments.stripe.customers, writes);
    return { ...store, writes };
  }
  function railsAliveAgain(reason: "live" | "suppressed" | "lifted") {
    ports.identity.mockImplementation(() => {
      const data = readers(Date.now(), true);
      return {
        ...data,
        isSuppressed: async () => reason !== "live",
        isLifted: async () => reason === "lifted",
        legacyIndex: {
          ...data.legacyIndex,
          lookup: vi.fn(async () =>
            reason === "live"
              ? [{ railsUserId: parseRailsUserId("105"), hasLiveRailsSubscription: true }]
              : [],
          ),
        },
      };
    });
  }
  it.each([
    ["a lapsed Rails payer", false],
    ["a lapsed payer whose suppressed address was lifted", true],
  ])("%s buys on CB and is fulfilled, leaving the Rails customer alone", async (_who, lifted) => {
    const store = lapsedReturner();
    if (lifted) railsAliveAgain("lifted");
    const orders = simulateBuilder();
    const form = checkoutForm(await pricing());
    await expect(startSubscriptionCheckout(form)).rejects.toThrow("redirect " + session.url);
    expect(orders.size).toBe(1);
    expect(store.invoices).toHaveBeenCalledWith({
      customer: railsCustomer,
      status: "open",
      limit: 1,
    });
    expect(store.retrieve).toHaveBeenCalledWith(railsCustomer);
    expect(ports.identity).toHaveBeenCalled();
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    // Fulfilment re-reads billing: the new CB plan plus the ended Rails plan.
    store.history.mockImplementation(async (query) => ({
      data: query?.customer === railsCustomer ? [endedRailsPlan] : [expanded.subscription],
      has_more: false,
    }));
    const done = await fulfillMembershipCheckout(signed, snapshot, expanded);
    expect(done.userId).toBe(buyer.id);
    expect(store.subscriptions).toHaveLength(1);
    // The purchase is on the buyer's own CB customer, never the Rails one,
    // and nothing wrote to any Stripe customer.
    expect(ports.individual.mock.calls.map(([input]) => input.customerId)).toEqual([customer.id]);
    expect(store.writes.create).not.toHaveBeenCalled();
    expect(store.writes.update).not.toHaveBeenCalled();
    expect(store.writes.del).not.toHaveBeenCalled();
  });
  // The list of old accounts leaves out one whose deletion on the old site stopped halfway.
  // Its owner can come back with a first account here, and only Stripe knows of the plan.
  it.each(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"])(
    "an old plan that nothing here knows of (%s) refuses the sale before Stripe is asked to charge",
    async (status) => {
      const store = lapsedReturner([{ ...endedRailsPlan, status, ended_at: null }], null);
      railsAliveAgain("lifted");
      const orders = simulateBuilder();
      await refusedForBilling();
      expect(orders.size).toBe(0);
      expect(ports.individual).not.toHaveBeenCalled();
      expect(store.writes.create).not.toHaveBeenCalled();
      expect(store.writes.update).not.toHaveBeenCalled();
    },
  );
  it("the same plan, seen only once they had paid: fulfilment holds it with no grant", async () => {
    const store = commerceStore(null);
    railsAliveAgain("lifted");
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    store.customers.mockResolvedValue({ data: [{ id: railsCustomer }], has_more: false });
    store.history.mockImplementation(async (query) => ({
      data:
        query?.customer === railsCustomer
          ? [{ ...endedRailsPlan, status: "active", ended_at: null }]
          : [expanded.subscription],
      has_more: false,
    }));
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, expanded),
      signed.id,
      "stripe-history",
    );
    expect(store.subscriptions).toHaveLength(0);
  });
  it.each(["live", "suppressed"] as const)(
    "routing turns Rails (%s) between the start and payment: fulfilment refuses with no grant",
    async (reason) => {
      const store = lapsedReturner();
      const orders = simulateBuilder();
      await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
        "redirect " + session.url,
      );
      const [hosted] = orders.values();
      if (!hosted) throw new Error("Checkout did not reach Builder");
      const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
      store.history.mockImplementation(async (query) => ({
        data: query?.customer === railsCustomer ? [endedRailsPlan] : [expanded.subscription],
        has_more: false,
      }));
      railsAliveAgain(reason);
      await expectHeld(
        () => fulfillMembershipCheckout(signed, snapshot, expanded),
        signed.id,
        "stripe-history",
      );
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  // PR 230 r3 (Astra B2): the start stamps a lapsed clearance on the session,
  // so fulfilment routes again even when the old customer no longer shows up.
  async function stampedOrder() {
    const store = lapsedReturner();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    expect(ports.individual.mock.calls.map(([input]) => input.lapsedReturner)).toEqual([true]);
    expect(hosted.metadata).toMatchObject({ egghead_lapsed_returner: "1" });
    // The stamp stays on the session; renewals never see it.
    expect(hosted.subscription_data.metadata).not.toHaveProperty("egghead_lapsed_returner");
    const order = paidOrder(hosted, 1, 15000, 15000);
    // The Rails customer has vanished from the email lookup: history reads none.
    store.customers.mockResolvedValue({ data: [], has_more: false });
    store.history.mockImplementation(async () => ({
      data: [order.expanded.subscription],
      has_more: false,
    }));
    return { store, ...order };
  }
  it.each(["live", "suppressed"] as const)(
    "a stamped session whose history vanished still routes: Rails (%s) holds it with no grant",
    async (reason) => {
      const { store, signed, expanded, snapshot } = await stampedOrder();
      railsAliveAgain(reason);
      await expectHeld(
        () => fulfillMembershipCheckout(signed, snapshot, expanded),
        signed.id,
        "stripe-history",
      );
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  it("a stamped session whose history vanished holds when the index is unavailable", async () => {
    const { store, signed, expanded, snapshot } = await stampedOrder();
    ports.identity.mockImplementation(() =>
      readers(Date.now() - 72 * 60 * 60 * 1000 - 60_000, true),
    );
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, expanded),
      signed.id,
      "stripe-history",
    );
    expect(store.subscriptions).toHaveLength(0);
  });
  it("a stamped session whose history vanished fulfils when routing still clears", async () => {
    const { store, signed, expanded, snapshot } = await stampedOrder();
    ports.identity.mockClear();
    const done = await fulfillMembershipCheckout(signed, snapshot, expanded);
    expect(done.userId).toBe(buyer.id);
    expect(store.subscriptions).toHaveLength(1);
    expect(ports.identity).toHaveBeenCalled();
  });
  it("an ordinary session is unstamped and fulfils without routing", async () => {
    const store = commerceStore();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    expect(ports.individual.mock.calls.map(([input]) => input.lapsedReturner)).toEqual([undefined]);
    expect(hosted.metadata).not.toHaveProperty("egghead_lapsed_returner");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    store.history.mockResolvedValue({ data: [expanded.subscription], has_more: false });
    railsAliveAgain("live");
    ports.identity.mockClear();
    const done = await fulfillMembershipCheckout(signed, snapshot, expanded);
    expect(done.userId).toBe(buyer.id);
    expect(ports.identity).not.toHaveBeenCalled();
  });
  // PR 230 r3 (Opus 1) and r4 (Astra B3): billing is read under both the
  // account's address and the paying Stripe customer's; routing reads only
  // the account's, as the start did.
  const driftedEmail = "drifted@example.invalid";
  async function paidLapsedOrder() {
    const store = lapsedReturner();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const order = paidOrder(hosted, 1, 15000, 15000);
    store.history.mockImplementation(async (query) => ({
      data: query?.customer === railsCustomer ? [endedRailsPlan] : [order.expanded.subscription],
      has_more: false,
    }));
    const drifted = {
      ...order.expanded,
      customer: { ...customer, email: driftedEmail },
    };
    return { store, ...order, drifted };
  }
  it("a drifted Stripe email: routing reads the account's address, never the Stripe one", async () => {
    const { store, signed, snapshot, drifted } = await paidLapsedOrder();
    // The old Rails customer is filed under the account's address only; the
    // drifted address lists the paying customer itself, whose only
    // subscription is this purchase: it must not count against the buyer.
    store.customers.mockImplementation(async (query) => ({
      data:
        query?.email === buyer.email
          ? [{ id: railsCustomer }]
          : query?.email === driftedEmail
            ? [{ id: customer.id }]
            : [],
      has_more: false,
    }));
    // Rails is alive under the drifted address: routing it there would refuse.
    const lookup = vi.fn(async (email: string) =>
      email === driftedEmail
        ? [{ railsUserId: parseRailsUserId("105"), hasLiveRailsSubscription: true }]
        : [],
    );
    ports.identity.mockImplementation(() => {
      const data = readers(Date.now(), true);
      return { ...data, legacyIndex: { ...data.legacyIndex, lookup } };
    });
    const done = await fulfillMembershipCheckout(signed, snapshot, drifted);
    expect(done.userId).toBe(buyer.id);
    expect(store.subscriptions).toHaveLength(1);
    expect(lookup.mock.calls.map(([email]) => email)).toEqual([buyer.email]);
    // Both addresses were read for billing.
    const listed = new Set(store.customers.mock.calls.map(([query]) => query?.email));
    expect(listed.has(buyer.email) && listed.has(driftedEmail)).toBe(true);
  });
  it.each([
    ["a live plan", { status: "active", ended_at: null }],
    // Ended, but never routed: no stamp or index check covered that address.
    ["an ended plan", {}],
  ] as const)("%s filed only under the Stripe customer's address refuses", async (_name, plan) => {
    const store = commerceStore();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    const other = "cus_other_address";
    store.customers.mockImplementation(async (query) => ({
      data: query?.email === driftedEmail ? [{ id: other }] : [],
      has_more: false,
    }));
    store.history.mockImplementation(async (query) => ({
      data:
        query?.customer === other
          ? [{ ...endedRailsPlan, id: "sub_other_live", customer: other, ...plan }]
          : [expanded.subscription],
      has_more: false,
    }));
    const drifted = { ...expanded, customer: { ...customer, email: driftedEmail } };
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, drifted),
      signed.id,
      "payer-address",
    );
    expect(store.subscriptions).toHaveLength(0);
    // The same plan under no address the buyer paid with is no overlap.
    const done = await fulfillMembershipCheckout(signed, snapshot, expanded);
    expect(done.userId).toBe(buyer.id);
  });
  // PR 230 r4: a routing read that fails at a stamped fulfilment holds for
  // the desk under the overlap alarm, through the handler's own step wrapper.
  const failingReads = [
    "suppression",
    "routing account",
    "legacy index lookup",
    "legacy index run",
    "lapsed account lookup",
  ] as const;
  it.each(failingReads)(
    "a stamped fulfilment whose %s read throws holds as checkout-billing-overlap",
    async (failing) => {
      const { store, signed, expanded, snapshot } = await stampedOrder();
      ports.identity.mockImplementation(() => {
        const data = readers(Date.now(), true);
        if (failing === "suppression") return { ...data, isSuppressed: outage };
        if (failing === "routing account") return { ...data, cbUserExists: outage };
        if (failing === "legacy index lookup")
          return { ...data, legacyIndex: { ...data.legacyIndex, lookup: outage } };
        if (failing === "legacy index run")
          return { ...data, legacyIndex: { ...data.legacyIndex, newestCompletedRun: outage } };
        return data;
      });
      const db = ports.database();
      const original = db.select;
      const select = original.bind(db);
      if (failing === "lapsed account lookup")
        // The lapsed check's lookup by address is the only users read awaited
        // without a lock; fulfilment's own account read by id locks (r8).
        db.select = (fields?: Record<string, unknown>) => ({
          from: (key: unknown) => {
            const real = select(fields).from(key);
            if (key !== tables.users) return real;
            return {
              where: (condition: unknown) => ({
                limit: (count: number) => {
                  const limited = real.where(condition).limit(count);
                  // Awaited as is, it fails; locked with .for(), it reads.
                  const failed = Promise.reject(new Error("synthetic outage"));
                  failed.catch(() => undefined);
                  return Object.assign(failed, { for: (mode: unknown) => limited.for(mode) });
                },
              }),
            };
          },
        });
      try {
        const { captureDataError } = await import("../../src/inngest/subscription-billing");
        expect(
          await captureDataError(() => fulfillMembershipCheckout(signed, snapshot, expanded)),
        ).toEqual({ ok: false, code: "checkout-billing-overlap" });
        await expectHeld(
          () => fulfillMembershipCheckout(signed, snapshot, expanded),
          signed.id,
          // An index it can't read is routing's own refusal, not a failed read.
          failing.startsWith("legacy index") ? "stripe-history" : "old-site-unread",
        );
        expect(store.subscriptions).toHaveLength(0);
      } finally {
        db.select = original;
      }
    },
  );
  it("sealed, a stamped fulfilment that can't read the old plan is tried again, not held", async () => {
    const { store, signed, expanded, snapshot } = await stampedOrder();
    const hasRunningOldPlan = vi.fn<() => Promise<boolean>>();
    const marked = [{ railsUserId: parseRailsUserId("105"), hasLiveRailsSubscription: true }];
    ports.identity.mockImplementation(() => {
      // Loaded 400 days ago, under the seal.
      const data = readers(Date.now() - 400 * 24 * 60 * 60 * 1000, true);
      return {
        ...data,
        legacyIndex: { ...data.legacyIndex, lookup: async () => marked },
        seal: {
          run: data.legacyIndex.newestCompletedRun,
          hasRunningOldPlan,
          releasedRailsIds: async () => new Set(),
        },
      };
    });
    const { captureDataError } = await import("../../src/inngest/subscription-billing");
    const { EndedPlanUnreadError } = await import("../../src/subscriptions/pilot");
    const deliver = () =>
      captureDataError(() => fulfillMembershipCheckout(signed, snapshot, expanded));
    hasRunningOldPlan.mockRejectedValueOnce(new EndedPlanUnreadError("plans", null));
    // Thrown past the handler's wrapper, so the event comes again.
    await expect(deliver()).rejects.toThrow(EndedPlanUnreadError);
    expect(store.subscriptions).toHaveLength(0);
    hasRunningOldPlan.mockResolvedValue(false);
    expect(await deliver()).toMatchObject({ ok: true });
    expect(store.subscriptions).toHaveLength(1);
  });
  // PR 230 r5 (Astra B1): a drift in case alone is a different Stripe list.
  it("a live plan listed only under a case-drifted Stripe address refuses", async () => {
    const store = commerceStore();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    const mixedCase = "Buyer@example.invalid";
    expect(mixedCase.toLowerCase()).toBe(buyer.email);
    const other = "cus_mixed_case";
    // Stripe's list is case-sensitive, and search has not indexed it yet.
    searchFindsNothing();
    store.customers.mockImplementation(async (query) => ({
      data: query?.email === mixedCase ? [{ id: other }] : [],
      has_more: false,
    }));
    store.history.mockImplementation(async (query) => ({
      data:
        query?.customer === other
          ? [
              {
                ...endedRailsPlan,
                id: "sub_mixed_live",
                customer: other,
                status: "active",
                ended_at: null,
              },
            ]
          : [expanded.subscription],
      has_more: false,
    }));
    const drifted = { ...expanded, customer: { ...customer, email: mixedCase } };
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, drifted),
      signed.id,
      "payer-address",
    );
    expect(store.subscriptions).toHaveLength(0);
  });
  // PR 230 r6 (Astra B1): with case-only drift both spellings can reach the
  // same Rails customer. The account's routed check judges it once; only
  // customers the payer's spelling alone reaches are judged again.
  const mixedCaseBuyer = "Buyer@example.invalid";
  async function caseDriftedReturner(payerOnly: Row[] | null) {
    const order = await stampedOrder();
    const other = "cus_payer_only";
    searchFindsNothing();
    order.store.customers.mockImplementation(async (query) => ({
      data:
        query?.email === buyer.email
          ? [{ id: railsCustomer }]
          : query?.email === mixedCaseBuyer
            ? [{ id: railsCustomer }, ...(payerOnly ? [{ id: other }] : [])]
            : [],
      has_more: false,
    }));
    order.store.history.mockImplementation(async (query) => ({
      data:
        query?.customer === railsCustomer
          ? [endedRailsPlan]
          : query?.customer === other
            ? (payerOnly ?? [])
            : [order.expanded.subscription],
      has_more: false,
    }));
    ports.identity.mockImplementation(() => readers(Date.now(), true));
    const drifted = {
      ...order.expanded,
      customer: { ...customer, email: mixedCaseBuyer },
    };
    return { ...order, drifted, other };
  }
  it("a stamped returner with case-only drift, both spellings reaching the same settled plan, fulfils", async () => {
    const { store, signed, snapshot, drifted } = await caseDriftedReturner(null);
    const done = await fulfillMembershipCheckout(signed, snapshot, drifted);
    expect(done.userId).toBe(buyer.id);
    expect(store.subscriptions).toHaveLength(1);
    // Both spellings were listed.
    const listed = new Set(store.customers.mock.calls.map(([query]) => query?.email));
    expect(listed.has(buyer.email) && listed.has(mixedCaseBuyer)).toBe(true);
  });
  it.each([
    ["a live plan", { status: "active", ended_at: null }],
    ["an ended plan", {}],
  ] as const)(
    "case-only drift where another customer under the payer's spelling has %s refuses",
    async (_name, plan) => {
      const { store, signed, snapshot, drifted } = await caseDriftedReturner([
        { ...endedRailsPlan, id: "sub_payer_only", customer: "cus_payer_only", ...plan },
      ]);
      await expectHeld(
        () => fulfillMembershipCheckout(signed, snapshot, drifted),
        signed.id,
        "payer-address",
      );
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  it.each(["account", "payer"] as const)(
    "case-only drift with an incomplete customer listing on the %s side refuses",
    async (side) => {
      const { store, signed, snapshot, drifted } = await caseDriftedReturner(null);
      const cut = side === "account" ? buyer.email : mixedCaseBuyer;
      const listing = store.customers.getMockImplementation();
      store.customers.mockImplementation(async (query) => {
        const page = (await listing?.(query)) ?? { data: [], has_more: false };
        return query?.email === cut ? { ...page, has_more: true } : page;
      });
      await expectHeld(
        () => fulfillMembershipCheckout(signed, snapshot, drifted),
        signed.id,
        side === "account" ? "too-many-customers" : "payer-address",
      );
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  it("a customer the account's listing reached is judged by that check, even if a later listing misses it", async () => {
    const { store, signed, snapshot, drifted, other } = await caseDriftedReturner([
      {
        ...endedRailsPlan,
        id: "sub_payer_only",
        customer: "cus_payer_only",
        status: "active",
        ended_at: null,
      },
    ]);
    // The first listing under the account's address reaches the live
    // customer; any later one (a re-list, or the payer read's lowercase pass)
    // misses it. The account check must judge the set the exclusion used.
    let accountListings = 0;
    store.customers.mockImplementation(async (query) => ({
      data:
        query?.email === buyer.email
          ? ++accountListings === 1
            ? [{ id: other }]
            : []
          : query?.email === mixedCaseBuyer
            ? [{ id: other }]
            : [],
      has_more: false,
    }));
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, drifted),
      signed.id,
      "stripe-history",
    );
    expect(store.subscriptions).toHaveLength(0);
  });
  // PR 230 r7 (Astra B1): the review cap counts every distinct customer
  // either address reaches, the buyer's own included, as main's single read
  // over both did; never only the payer-only ones.
  async function crowdedDrift(
    stamped: boolean,
    account: number,
    payerOnly: number,
    payerEmail = mixedCaseBuyer,
  ) {
    const order = stamped
      ? await stampedOrder()
      : await (async () => {
          const store = commerceStore();
          const orders = simulateBuilder();
          await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
            "redirect " + session.url,
          );
          const [hosted] = orders.values();
          if (!hosted) throw new Error("Checkout did not reach Builder");
          expect(hosted.metadata).not.toHaveProperty("egghead_lapsed_returner");
          return { store, ...paidOrder(hosted, 1, 15000, 15000) };
        })();
    // Two customers both addresses reach, and the buyer's own under both.
    const shared = [{ id: customer.id }, ...customerIds("cus_shared_", 2)];
    searchFindsNothing();
    order.store.customers.mockImplementation(async (query) => ({
      data:
        query?.email === buyer.email
          ? [...shared, ...customerIds("cus_account_", account)]
          : query?.email === payerEmail
            ? [...shared, ...customerIds("cus_payer_", payerOnly)]
            : [],
      has_more: false,
    }));
    // No egghead plan anywhere but the purchase itself.
    order.store.history.mockImplementation(async (query) => ({
      data: query?.customer === customer.id ? [order.expanded.subscription] : [],
      has_more: false,
    }));
    ports.identity.mockImplementation(() => readers(Date.now(), true));
    const drifted = { ...order.expanded, customer: { ...customer, email: payerEmail } };
    return { ...order, drifted };
  }
  it.each([
    // 3 shared (the buyer's own included) + 3 account-only + 4 payer-only.
    [true, 3, 4],
    [false, 3, 4],
    [false, 1, 6],
    [false, 1, 6, driftedEmail],
  ])(
    "drifted, 10 distinct customers over both addresses (shared ones once) clears; stamped %s, %i account-only, %i payer-only",
    async (stamped, account, payerOnly, payerEmail?: string) => {
      const { store, signed, snapshot, drifted } = await crowdedDrift(
        stamped,
        account,
        payerOnly,
        payerEmail,
      );
      const done = await fulfillMembershipCheckout(signed, snapshot, drifted);
      expect(done.userId).toBe(buyer.id);
      expect(store.subscriptions).toHaveLength(1);
    },
  );
  it.each([
    [true, 3, 5],
    [false, 3, 5],
    [false, 1, 7],
    // A different address, not just its case: each alone stays under the
    // cap (4 and 10), only the union is over it.
    [false, 1, 7, driftedEmail],
  ])(
    "drifted, 11 distinct customers over both addresses refuses with no grant; stamped %s, %i account-only, %i payer-only",
    async (stamped, account, payerOnly, payerEmail?: string) => {
      const { store, signed, snapshot, drifted } = await crowdedDrift(
        stamped,
        account,
        payerOnly,
        payerEmail,
      );
      await expectHeld(
        () => fulfillMembershipCheckout(signed, snapshot, drifted),
        signed.id,
        "payer-address",
      );
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  // PR 230 r5 (Astra B2): an unstamped start never routed anything, so an
  // ended history that turns up before payment holds, as on main.
  it("an unstamped signed-in session whose ended history appeared between the start and payment holds", async () => {
    const store = commerceStore();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    expect(hosted.metadata).not.toHaveProperty("egghead_lapsed_returner");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    // A settled, canceled Rails plan shows up, and routing would clear it.
    store.customers.mockResolvedValue({ data: [{ id: railsCustomer }], has_more: false });
    store.history.mockImplementation(async (query) => ({
      data: query?.customer === railsCustomer ? [endedRailsPlan] : [expanded.subscription],
      has_more: false,
    }));
    ports.identity.mockImplementation(() => readers(Date.now(), true));
    await expectHeld(
      () => fulfillMembershipCheckout(signed, snapshot, expanded),
      signed.id,
      "ended-since-start",
    );
    expect(store.subscriptions).toHaveLength(0);
  });
  // Nit 2: an ordinary buyer whose Stripe address drifted still fulfils.
  it("an ordinary buyer with a drifted Stripe address and no other billing fulfils", async () => {
    const store = commerceStore();
    const orders = simulateBuilder();
    await expect(startSubscriptionCheckout(checkoutForm(await pricing()))).rejects.toThrow(
      "redirect " + session.url,
    );
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    const { signed, expanded, snapshot } = paidOrder(hosted, 1, 15000, 15000);
    store.customers.mockImplementation(async (query) => ({
      data: query?.email === driftedEmail ? [{ id: customer.id }] : [],
      has_more: false,
    }));
    store.history.mockResolvedValue({ data: [expanded.subscription], has_more: false });
    const drifted = { ...expanded, customer: { ...customer, email: driftedEmail } };
    const done = await fulfillMembershipCheckout(signed, snapshot, drifted);
    expect(done.userId).toBe(buyer.id);
    expect(store.subscriptions).toHaveLength(1);
  });
  it("a signed-in buyer whose address names another CB account is refused", async () => {
    const store = lapsedReturner();
    // The exact stored row for this address belongs to someone else.
    const [row] = store.table(tables.users);
    if (!row) throw new Error("Missing buyer row");
    store.table(tables.users).unshift({ ...row, id: "someone-else" });
    await refusedForBilling();
    expect(ports.individual).not.toHaveBeenCalled();
  });
  it.each([
    [
      "a live Rails subscription in the legacy index",
      { live: true, suppressed: false, stale: false },
    ],
    ["a suppression row nobody lifted", { live: false, suppressed: true, stale: false }],
    ["a stale legacy index", { live: false, suppressed: false, stale: true }],
  ])("refuses an ended plan when routing finds %s", async (_name, options) => {
    lapsedReturner();
    ports.identity.mockImplementation(() => {
      const data = readers(
        options.stale ? Date.now() - 72 * 60 * 60 * 1000 - 60_000 : Date.now(),
        true,
      );
      return {
        ...data,
        isSuppressed: async () => options.suppressed,
        legacyIndex: {
          ...data.legacyIndex,
          lookup: vi.fn(async () =>
            options.live
              ? [{ railsUserId: parseRailsUserId("105"), hasLiveRailsSubscription: true }]
              : [],
          ),
        },
      };
    });
    await refusedForBilling();
    expect(ports.individual).not.toHaveBeenCalled();
  });
  it.each([
    [
      "set to cancel at period end",
      { status: "active", ended_at: null, cancel_at_period_end: true },
    ],
    ["past_due", { status: "past_due", ended_at: null }],
    ["canceled but not yet ended", { status: "canceled", ended_at: null }],
  ])("still refuses a Rails plan %s, without asking routing", async (_name, patch) => {
    const store = lapsedReturner([{ ...endedRailsPlan, ...patch }]);
    ports.identity.mockClear();
    await refusedForBilling();
    expect(ports.individual).not.toHaveBeenCalled();
    expect(store.invoices).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "a lifted address (%s) buys nothing while a plan still runs elsewhere, or after its lift ended",
    async (ended) => {
      const running = { ...endedRailsPlan, status: "active", ended_at: null };
      const store = lapsedReturner(ended ? [endedRailsPlan] : [running]);
      railsAliveAgain(ended ? "suppressed" : "lifted");
      await refusedForBilling();
      expect(ports.individual).not.toHaveBeenCalled();
      expect(store.subscriptions).toHaveLength(0);
    },
  );
  it.each([
    ["", false],
    [" on a lifted address", true],
  ])("refuses an ended plan whose customer still owes an invoice%s", async (_where, lifted) => {
    const store = lapsedReturner();
    if (lifted) railsAliveAgain("lifted");
    store.invoices.mockImplementation(async (query) => ({
      data: query?.status === "uncollectible" ? [{ id: "in_old" }] : [],
      has_more: false,
    }));
    await refusedForBilling("owes");
    expect(ports.individual).not.toHaveBeenCalled();
  });

  async function purchase(seats: number, subtotal: number, total: number) {
    const team = seats > 1;
    const store = commerceStore();
    const orders = simulateBuilder();
    const html = await pricing(
      team
        ? { checkout: "team", plan: "annual", quantity: String(seats) }
        : total === subtotal
          ? {}
          : { checkout: "individual", plan: "annual", coupon: "SAVE" },
    );
    const form = checkoutForm(html);
    expect(form.get("quotedCents")).toBe(String(total));
    expect(form.get("quantity")).toBe(String(seats));
    expect(html).toContain(
      new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(total / 100),
    );
    const submit = () =>
      expect(startSubscriptionCheckout(form)).rejects.toThrow("redirect " + session.url);
    await submit();
    await submit(); // Retry after a lost response must keep the same reservation.
    expect(orders.size).toBe(1);
    const [hosted] = orders.values();
    if (!hosted) throw new Error("Checkout did not reach Builder");
    expect(hosted.line_items).toEqual([{ price: price.id, quantity: seats }]);
    expect(hosted.success_url).toBe(apex + "/thanks/subscription?session_id={CHECKOUT_SESSION_ID}");
    expect(hosted.cancel_url).toMatch(/^https:\/\/egghead\.io\/pricing\?/);
    if (total !== subtotal) expect(hosted).toMatchObject({ discounts: [{ coupon: offer.coupon }] });
    expect(store.subscriptions).toHaveLength(0);

    const { signed, expanded, snapshot } = paidOrder(hosted, seats, subtotal, total);
    store.history.mockResolvedValue({ data: [expanded.subscription], has_more: false });
    const fulfill = team ? fulfillTeamCheckout : fulfillMembershipCheckout;
    await expect(
      fulfill(signed, snapshot, { ...expanded, amount_total: total - 1 }),
    ).rejects.toMatchObject({
      code: total === subtotal ? "checkout-buyer-unverified" : "checkout-offer-mismatch",
    });
    expect(store.subscriptions).toHaveLength(0);
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "0");
    const first = await fulfill(signed, snapshot, expanded);
    expect(first.userId).toBe(buyer.id);
    expect(await fulfill(signed, snapshot, expanded)).toEqual(first);
    expect(store.table(tables.merchantSession)).toHaveLength(1);
    expect(store.table(tables.merchantSubscription)).toHaveLength(1);
    expect(store.subscriptions).toHaveLength(1);
    const fields = store.subscriptions[0]?.["fields"];
    const initial = subscriptionStateSchema.parse(
      fields && typeof fields === "object" ? Reflect.get(fields, "membershipState") : null,
    );
    expect(subscriptionBeneficiaries(initial, now)).toEqual([]);
    const { state } = reconcileBilling(initial, snapshot, team);
    expect(state.seats).toBe(seats);
    const grants = subscriptionBeneficiaries(state, now);
    expect(grants).toEqual([buyer.id]);
    expect(reconcileBilling(state, snapshot, team).status).toBe("unchanged");
    return grants;
  }
  it.each([15000, 14001])(
    "Individual Pro · %i cents survives retries, delayed delivery and a new session",
    async (total) => {
      await checkPlayback("pro-lesson", false);
      const grants = await purchase(1, 15000, total);
      viewer(buyer.id, grants);
      await checkPlayback("pro-lesson", true);
    },
  );
  it.each(Array.from({ length: 99 }, (_, i) => i + 2))(
    "Team Pro · simulated roster writer delivers the buyer seat for %i seats",
    async (seats) => {
      // Scope the hypothetical writer to this test only. The real policy above is closed.
      using allowed = vi.spyOn(policy, "teamWritesAllowed").mockReturnValue(true);
      using assertAllowed = vi
        .spyOn(policy, "assertTeamWritesAllowed")
        .mockImplementation(() => undefined);
      const tier = price.tiers.find(
        (t) => t.up_to === null || (t.up_to !== undefined && seats <= t.up_to),
      );
      if (!tier) throw new Error("Missing tier");
      const total = tier.unit_amount * seats;
      const grants = await purchase(seats, total, total);
      if (seats === 100) {
        viewer(buyer.id, grants);
        await checkPlayback("pro-lesson", true);
      }
      expect(allowed).toHaveBeenCalled();
      expect(assertAllowed).toHaveBeenCalled();
    },
  );
  it("Team Pro · explicit EGGHEAD_TEAM_WRITES_ENABLED=1 runs real write-policy without mocking", async () => {
    vi.stubEnv("EGGHEAD_TEAM_WRITES_ENABLED", "1");
    expect(policy.teamWritesAllowed()).toBe(true);
    const seats = 5;
    const tier = price.tiers.find(
      (t) => t.up_to === null || (t.up_to !== undefined && seats <= t.up_to),
    );
    if (!tier) throw new Error("Missing tier");
    const total = tier.unit_amount * seats;
    const grants = await purchase(seats, total, total);
    viewer(buyer.id, grants);
    await checkPlayback("pro-lesson", true);
    // Pausing team sales closes pricing while keeping production team writes alive.
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
    expect(policy.teamWritesAllowed()).toBe(true);
    expect(await pricing({ checkout: "team" })).toContain("Team checkout is paused");
  });
});
