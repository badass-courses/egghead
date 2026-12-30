import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex";
import { z } from "zod";

import nextConfig from "../../next.config";
import { config, proxy } from "../../src/proxy";
import formerNames from "../../src/routing/former-names.json";
import { formerNameDestination } from "../../src/routing/former-names";
import { CONTENT_GAP_REDIRECTS, contentGapDestination } from "../../src/routing/legacy-redirects";
import { EGGHEAD_ORIGIN } from "../../src/routing/rails-host";
import { firstMatch, redirects, resolveAppRoute } from "./route-table";
import { readNativeRedirectGraph } from "./content-gap-native-graph";
import { readContentGapAccounting } from "./content-gap-accounting";

const nativeGraph = await readNativeRedirectGraph();
const nativeTerminals = new Set(nativeGraph.terminalPaths);
const generatedTypes = await readFile(
  new URL("../../.next/types/routes.d.ts", import.meta.url),
  "utf8",
);
function generatedRoutes(name: "AppRoutes" | "AppRouteHandlerRoutes") {
  const body = new RegExp(`^type ${name} = (.+)$`, "m").exec(generatedTypes)?.[1];
  assert.ok(body, `run next typegen: missing ${name}`);
  return body === "never"
    ? []
    : z.array(z.string().startsWith("/")).parse(JSON.parse(`[${body.replace(/\s*\|\s*/g, ",")}]`));
}

// Positive classification of actual page/handler ownership. Redirect and
// retired-rewrite declarations are not handlers; these finite keys deliberately
// replace some retired content responses before beforeFiles rewrites run.
const publicContentRoutes = new Set([
  "/",
  "/[slug]",
  "/[slug]/[entry]",
  "/courses",
  "/courses/[course]",
  "/lessons",
  "/lessons/[slug]",
  "/lessons/[slug]/embed",
  "/q/[[...all]]",
  "/blog",
  "/blog/[slug]",
  "/podcasts",
  "/podcasts/[slug]",
  "/talks",
  "/talks/[slug]",
  "/campaigns",
  "/campaigns/[slug]",
  "/case-studies",
  "/case-studies/[slug]",
  "/success-stories",
  "/success-stories/[slug]",
  "/workshops",
  "/workshops/[id]",
]);
const publicContentFamilies = new Set([
  "courses",
  "lessons",
  "q",
  "instructors",
  "tags",
  "blog",
  "podcasts",
  "talks",
  "campaigns",
  "case-studies",
  "success-stories",
  // Old public guides. The invoices beside them stay protected by their own routes below.
  "workshop",
  "workshops",
  "playlists",
  "collections",
]);

const samples = z
  .array(
    z.object({
      source: z.string(),
      destination: z.string(),
      sample: z.enum(["high-traffic", "tail"]),
    }),
  )
  .parse(
    JSON.parse(
      await readFile(new URL("./fixtures/content-gap-sample.json", import.meta.url), "utf8"),
    ),
  );

const topGapSamples = z
  .array(
    z.object({
      source: z.string(),
      destination: z.string(),
      rank: z.number().int().min(1).max(50),
    }),
  )
  .parse(
    JSON.parse(
      await readFile(new URL("./fixtures/content-gap-top50.json", import.meta.url), "utf8"),
    ),
  );

// Lessons and courses that came in after the forwards were made. The page answers for them
// now. A lesson has the address where it stands: alone, or in its course.
const imported = z
  .object({ courses: z.array(z.string()), lessons: z.record(z.string(), z.string()) })
  .parse(
    JSON.parse(
      await readFile(new URL("./fixtures/content-gap-imported.json", import.meta.url), "utf8"),
    ),
  );

// Config redirects run before proxy. Dynamic page redirects remain real HTTP
// work; a /[slug] route match is never treated as proof that content exists.
function candidatePath(source: string) {
  let path = source;
  const seen = new Set<string>();
  for (let hop = 0; hop < 8; hop++) {
    assert.ok(!seen.has(path), `redirect loop at ${path}`);
    seen.add(path);
    const hit = firstMatch(redirects, new URL(path, "https://egghead.io").pathname);
    if (hit) {
      path = hit.destination;
      continue;
    }
    const response = proxy(new NextRequest(new URL(path, "https://egghead.io")));
    const location = response.headers.get("location");
    if (location) {
      const target = new URL(location);
      path = `${target.pathname}${target.search}`;
      continue;
    }
    return path;
  }
  return assert.fail(`too many redirects for ${source}`);
}

void test("exclusive runtime categories sum exactly to the reported 2221 keys", async (t) => {
  const { counts, total } = await readContentGapAccounting();
  assert.equal(total, 2221);
  t.diagnostic(JSON.stringify({ contentGapAccounting: { ...counts, total } }));
});

void test("the lifetime offer reaches the closed-membership page, not home", () => {
  assert.equal(contentGapDestination("/forever"), "/pricing");
  assert.equal(candidatePath("/forever"), "/pricing");
});

void test("the sample contains the 50 busiest public URLs and ten sitemap tail URLs", () => {
  assert.equal(samples.filter((row) => row.sample === "high-traffic").length, 50);
  assert.equal(samples.filter((row) => row.sample === "tail").length, 10);
  assert.equal(new Set(samples.map((row) => row.source)).size, 60);
  for (const row of samples) {
    const path = candidatePath(row.source);
    assert.ok(resolveAppRoute(path), `${row.source} -> ${path}`);
    assert.ok(resolveAppRoute(row.destination), row.destination);
    if (contentGapDestination(path) !== undefined) assert.fail(`unresolved gap: ${path}`);
  }
});

void test("the 50 busiest gaps reach their audited exact or nearest-page destinations", () => {
  assert.equal(topGapSamples.length, 50);
  assert.deepEqual(
    topGapSamples.map((row) => row.rank),
    Array.from({ length: 50 }, (_, i) => i + 1),
  );
  for (const row of topGapSamples) {
    // For what came in, the page itself takes the last step.
    const name = row.source.split("/").at(-1) ?? "";
    const own = row.destination === (imported.lessons[name] ?? `/${name}`);
    const page = own ? row.source : row.destination;
    assert.equal(candidatePath(row.source), page, row.source);
    assert.ok(resolveAppRoute(row.destination), row.destination);
  }
});

void test("a lesson that came in is reached by its own address and its older names", () => {
  const olderNames = Object.entries(formerNames.lesson);
  const leadingHere = Object.entries(imported.lessons).flatMap(([lesson, own]) => {
    for (const path of [`/lessons/${lesson}`, `/${lesson}`, `/lessons/${lesson}/embed`, own]) {
      assert.equal(candidatePath(path), path, path);
      assert.ok(resolveAppRoute(path), path);
    }
    return olderNames
      .filter(([, to]) => to.split("/").at(-1) === lesson)
      .map(([name]) => ({ name, own }));
  });
  for (const { name, own } of leadingHere) {
    // Older names exist under /lessons/ only. The page there looks them up, in one step.
    assert.equal(candidatePath(`/lessons/${name}`), `/lessons/${name}`);
    assert.deepEqual(formerNameDestination("lesson", name), { path: own, temporary: false }, name);
  }
  assert.ok(leadingHere.length > 0);
  // Nothing else is sent to the search or to home for one of them.
  for (const { source } of CONTENT_GAP_REDIRECTS)
    for (const part of source.split("/")) assert.ok(!(part in imported.lessons), source);
});

void test("a course that came in is reached by its own address", () => {
  // The busiest of the old addresses. It stays with the newer course, which every member can use.
  const NEWER: Record<string, string> = {
    "/courses/build-an-app-with-the-aws-cloud-development-kit":
      "/full-stack-typescript-with-aws-cloud-development-kit-v2-2daa5cf1",
  };
  for (const course of imported.courses) {
    assert.equal(candidatePath(`/${course}`), `/${course}`);
    const path = `/courses/${course}`;
    assert.equal(candidatePath(path), NEWER[path] ?? path);
    assert.ok(resolveAppRoute(path), path);
  }
  for (const [lesson, own] of Object.entries(imported.lessons)) {
    const [course, entry] = own.slice(1).split("/");
    assert.equal(entry ?? course, lesson);
    // Its course came in too, or was here before.
    if (entry) assert.equal(candidatePath(`/${course}`), `/${course}`, own);
  }
});

void test("55 old courses and lessons reach their successor in one redirect", async () => {
  const successors = z
    .record(z.string(), z.string())
    .parse(
      JSON.parse(
        await readFile(new URL("./fixtures/content-gap-successors.json", import.meta.url), "utf8"),
      ),
    );
  const pairs = Object.entries(successors);
  assert.equal(pairs.length, 55);
  const sources = CONTENT_GAP_REDIRECTS.map(({ source }) => source);
  for (const [source, target] of pairs) {
    assert.equal(sources.filter((path) => path === source).length, 1, `${source} is listed once`);
    // No rule in front of it, and the list answers before any page does.
    assert.equal(firstMatch(redirects, source), undefined, source);
    const response = proxy(new NextRequest(`https://egghead.io${source}`));
    assert.equal(response.status, 307, source);
    assert.equal(response.headers.get("location"), `https://egghead.io${target}`, source);
    assert.equal(candidatePath(target), target, "the target isn't redirected");
    assert.equal(nativeGraph.nativeRedirects[target], undefined, "not by its page either");
    assert.ok(nativeGraph.terminalPaths.includes(target), target);
    assert.ok(resolveAppRoute(target), target);
  }
});

// Only these entries also forward directly on the old host and keep the
// public site's query. All other gaps still use the temporary fallback.
const sharedCourses = new Set([
  "/courses/build-an-app-with-the-aws-cloud-development-kit",
  "/courses/getting-started-with-eleventy-53c2",
  "/courses/use-webpack-2-for-production-javascript-applications",
  "/courses/use-typescript-to-develop-react-applications",
]);

void test("every finite gap is safe, matched, temporary, and non-looping", () => {
  const entries = CONTENT_GAP_REDIRECTS.map(
    ({ source, destination }) => [source, destination] as const,
  );
  assert.ok(entries.length > 0);
  assert.equal(new Set(entries.map(([source]) => source)).size, entries.length);
  for (const [source, destination] of entries) {
    assert.ok(source.startsWith("/") && !source.startsWith("//"), source);
    assert.ok(!source.includes("?") && !source.includes("#"), source);
    assert.notEqual(source, destination);
    assert.equal(contentGapDestination(destination), undefined, destination);
    const url = `https://egghead.io${source}`;
    assert.equal(unstable_doesMiddlewareMatch({ config, nextConfig, url }), true, source);
    for (const suffix of ["", "/"]) {
      const response = proxy(new NextRequest(`${url}${suffix}?ref=mail`));
      assert.equal(response.status, 307, source);
      assert.equal(
        response.headers.get("location"),
        `https://egghead.io${destination}${sharedCourses.has(source) ? "?ref=mail" : ""}`,
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
});

void test("map redirects ignore forged request origins, Host, and X-Forwarded-Host", () => {
  for (const origin of ["https://egghead.io", "https://attacker.invalid"]) {
    for (const pathname of ["/forever", "/forever/"]) {
      const response = proxy(
        new NextRequest(`${origin}${pathname}?token=discard-this`, {
          headers: { host: "attacker.invalid", "x-forwarded-host": "other-attacker.invalid" },
        }),
      );
      assert.equal(response.status, 307);
      assert.equal(response.headers.get("location"), "https://egghead.io/pricing");
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
});

void test("the pricing slash exemption only matches the exact address", () => {
  assert.equal(firstMatch(redirects, "/forever/"), undefined);
  for (const source of ["/forever-other", "/nested/forever", "/forever/other", "/nested/path"]) {
    assert.equal(firstMatch(redirects, `${source}/`)?.destination, source);
  }
});

void test("case siblings of the pricing slash exemption keep ordinary slash normalization", () => {
  for (const pathname of ["/FOREVER/", "/Forever/", "/fOrEvEr/"]) {
    assert.equal(firstMatch(redirects, pathname), undefined);
    const response = proxy(new NextRequest(`https://egghead.io${pathname}?page=2`));
    assert.equal(response.status, 308);
    assert.equal(
      response.headers.get("location"),
      `https://egghead.io${pathname.slice(0, -1)}?page=2`,
    );
    assert.equal(contentGapDestination(pathname), undefined);
    assert.equal(contentGapDestination(pathname.slice(0, -1)), undefined);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      assert.equal(
        proxy(new NextRequest(`https://egghead.io${pathname}`, { method })).headers.get(
          "x-middleware-next",
        ),
        "1",
      );
    }
    assert.equal(
      proxy(
        new NextRequest(`https://egghead.io${pathname}`, {
          headers: { "next-action": "synthetic" },
        }),
      ).headers.get("x-middleware-next"),
      "1",
    );
  }
  assert.equal(proxy(new NextRequest("https://egghead.io/forever/")).status, 307);
});

void test("map lookup does not decode or normalize unlisted boundary paths", () => {
  for (const pathname of [
    "/FOREVER",
    "/Forever",
    "/%66orever",
    "/forever%2F",
    "/%2Fforever",
    "/for%2Eever",
    "/%2e/forever",
    "/forever/%2e%2e",
    "/forever\\\\",
    "/\\\\forever",
    "\\\\forever",
    "//forever",
    "//forever/",
    "/forever//",
    "/api/auth/callback/github",
    "/auth/callback/github",
    "/login/callback/forever",
    "/api/auth/callback/github?callbackUrl=/forever",
  ]) {
    assert.equal(contentGapDestination(pathname), undefined, pathname);
  }
  for (const pathname of [
    "/FOREVER",
    "/forever%2F",
    "/for%2Eever",
    "//forever",
    "/api/auth/callback/github",
  ]) {
    assert.equal(
      proxy(new NextRequest(`https://egghead.io${pathname}`)).headers.get("x-middleware-next"),
      "1",
      pathname,
    );
  }
});

void test("unknown URLs, native content, writes, actions, and Rails host keep their owners", () => {
  for (const path of ["/", "/q/react", "/lessons/not-in-the-census", "/api/stripe/webhook"]) {
    assert.equal(contentGapDestination(path), undefined);
    assert.equal(
      proxy(new NextRequest(`https://egghead.io${path}`)).headers.get("x-middleware-next"),
      "1",
    );
  }
  const gap = CONTENT_GAP_REDIRECTS.find((row) => row.destination === "/");
  assert.ok(gap);
  const source = gap.source;
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    assert.equal(
      proxy(new NextRequest(`https://egghead.io${source}`, { method })).headers.get(
        "x-middleware-next",
      ),
      "1",
    );
  }
  assert.equal(
    proxy(
      new NextRequest(`https://egghead.io${source}`, { headers: { "next-action": "action-id" } }),
    ).headers.get("x-middleware-next"),
    "1",
  );
  assert.equal(
    proxy(new NextRequest(`https://egghead.io${source}`, { method: "HEAD" })).status,
    307,
  );
  assert.equal(
    proxy(
      new NextRequest("https://app.egghead.io/users/sign_in", {
        headers: { host: "app.egghead.io" },
      }),
    ).headers.get("location"),
    "https://egghead.io/login",
  );
});

void test("the complete map respects Next-generated routes with a public-content allowlist", () => {
  const pages = generatedRoutes("AppRoutes");
  const handlers = generatedRoutes("AppRouteHandlerRoutes");
  assert.ok(pages.includes("/[slug]"));
  assert.ok(handlers.includes("/api"));
  const nonContentRoutes = [...pages, ...handlers].filter(
    (route) => !publicContentRoutes.has(route),
  );
  const protectedRoutes = nonContentRoutes.map((route) => ({
    route,
    re: new RegExp(getRouteRegex(route).re.source.replace(/\$$/, "(?:/.*)?$")),
  }));
  const protectedRoots = new Set(
    nonContentRoutes.flatMap((route) => {
      const first = route.split("/")[1];
      return first && !first.startsWith("[") && !publicContentFamilies.has(first)
        ? [`/${first}`]
        : [];
    }),
  );
  for (const { source } of CONTENT_GAP_REDIRECTS) {
    assert.ok(!protectedRoutes.some(({ re }) => re.test(source)), source);
    assert.ok(
      ![...protectedRoots].some((root) => source === root || source.startsWith(`${root}/`)),
      source,
    );
    const railsResponse = proxy(
      new NextRequest(`https://app.egghead.io${source}`, {
        headers: { host: "app.egghead.io" },
      }),
    );
    if (sharedCourses.has(source)) {
      assert.equal(railsResponse.status, 307, source);
      assert.equal(
        railsResponse.headers.get("location"),
        EGGHEAD_ORIGIN + contentGapDestination(source),
      );
    } else {
      assert.notEqual(railsResponse.status, 307, `public fallback leaked to Rails host: ${source}`);
    }
  }
});

function predictedChains(source: string, freeMode = process.env["EGGHEAD_FREE_MODE"] === "1") {
  const chains: string[][] = [];
  function visit(path: string, trail: string[]) {
    assert.ok(!trail.includes(path), `cycle: ${[...trail, path].join(" -> ")}`);
    const url = new URL(path, "https://egghead.io");
    assert.equal(url.origin, "https://egghead.io");
    const configured = firstMatch(redirects, url.pathname);
    const response = configured ? undefined : proxy(new NextRequest(url));
    const location = response?.headers.get("location");
    const targets = configured
      ? [configured.destination]
      : location
        ? [new URL(location).pathname + new URL(location).search]
        : freeMode && url.pathname === "/pricing"
          ? ["/courses"]
          : (nativeGraph.nativeRedirects[url.pathname] ?? []);
    if (targets.length > 0) {
      assert.ok(trail.length < 2, `more than two hops: ${[...trail, path].join(" -> ")}`);
      for (const target of targets) visit(target, [...trail, path]);
      return;
    }
    chains.push([...trail, path]);
    assert.ok(
      nativeTerminals.has(url.pathname) ||
        ["/", "/courses", "/q", "/pricing"].includes(url.pathname) ||
        url.pathname.startsWith("/q/"),
      `unproven non-redirect terminal: ${path}`,
    );
    assert.ok(resolveAppRoute(path), `no handler for terminal: ${path}`);
  }
  visit(source, []);
  return chains;
}

void test("the pricing graph preserves main's free-mode branch without changing the map", async () => {
  const pricingSource = await readFile(
    new URL("../../src/app/pricing/page.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(pricingSource.includes('if (isEggheadFreeMode()) redirect("/courses");'));
  const freeModeSource = await readFile(new URL("../../src/free-mode.ts", import.meta.url), "utf8");
  assert.ok(freeModeSource.includes('process.env["EGGHEAD_FREE_MODE"] === "1"'));
  assert.deepEqual(predictedChains("/forever", false), [["/forever", "/pricing"]]);
  assert.deepEqual(predictedChains("/forever", true), [["/forever", "/pricing", "/courses"]]);
  assert.deepEqual(predictedChains("/forever/", true), [["/forever/", "/pricing", "/courses"]]);
  assert.equal(contentGapDestination("/forever"), "/pricing");
});

void test("all keys terminate within two hops through Next, the map, and native aliases", (t) => {
  const sources = [
    ...CONTENT_GAP_REDIRECTS.flatMap(({ source }) => [source, `${source}/`]),
    ...Object.keys(nativeGraph.nativeRedirects),
  ];
  for (const freeMode of [false, true]) {
    const maximum = Math.max(
      ...sources.flatMap((source) =>
        predictedChains(source, freeMode).map((chain) => chain.length - 1),
      ),
    );
    t.diagnostic(
      JSON.stringify({
        redirectGraph: {
          freeMode,
          keys: CONTENT_GAP_REDIRECTS.length,
          trailingSlashKeys: CONTENT_GAP_REDIRECTS.length,
          nativeAliases: Object.keys(nativeGraph.nativeRedirects).length,
          maximumHops: maximum,
        },
      }),
    );
  }
});

function assertNonemptySearch(body: string, url: URL) {
  if (url.pathname !== "/q" && !url.pathname.startsWith("/q/")) return undefined;
  const cards = /data-search-results-count=["'](\d+)["']/.exec(body)?.[1];
  assert.ok(
    cards && Number(cards) > 0,
    `no rendered search result cards: ${url.pathname}${url.search}`,
  );
  return Number(cards);
}

void test("the live search predicate rejects empty cards and missing markers, even with positive totals", () => {
  for (const path of ["/q/react", "/q?instructor=John%20Lindquist"]) {
    const url = new URL(path, "https://egghead.io");
    assert.throws(() => assertNonemptySearch('<p data-search-total="24"></p>', url));
    assert.throws(() => assertNonemptySearch('<div data-search-results-count="0"></div>', url));
    assertNonemptySearch('<div data-search-results-count="1"></div>', url);
  }
});

// Explicit read-only acceptance run (not a deployment):
// EGGHEAD_REDIRECT_PROOF_BASE=https://egghead-web.vercel.app pnpm routing:parity-contract
// Applies the candidate's actual config/proxy, then fetches its destination on
// the live CB app. Native aliases are followed by the live server, not mocked.
// One start queue covers all real requests, including followed redirects.
let readSlot = Promise.resolve();
async function readOnlyRequest(url: URL) {
  readSlot = readSlot.then(() => delay(125));
  await readSlot;
  return fetch(url, {
    redirect: "manual",
    headers: { "User-Agent": "Egghead-Desk-Redirect-Proof/1.0 (+https://egghead.io)" },
    signal: AbortSignal.timeout(45_000),
  });
}

const proofBase = process.env["EGGHEAD_REDIRECT_PROOF_BASE"];
if (proofBase) {
  const base = new URL(proofBase);
  assert.ok(base.protocol === "https:" || base.protocol === "http:");
  void describe("candidate redirects reach real CB 200 pages", { concurrency: 5 }, () => {
    const proofRows = [
      ...samples,
      ...topGapSamples.map(({ source, destination }) => ({
        source,
        destination,
        sample: "gap-high-traffic",
      })),
    ];
    for (const row of proofRows) {
      const sampledSearch = new URL(row.destination, base).pathname.startsWith("/q");
      void test(`${sampledSearch ? "search destination" : "content destination"}: ${row.sample}: ${row.source}`, async (t) => {
        async function follow(url: URL, remaining: number): Promise<void> {
          assert.ok(remaining > 0, `too many live redirects: ${row.source}`);
          assert.equal(url.origin, base.origin, `off-origin destination: ${url}`);
          const response = await readOnlyRequest(url);
          const body = await response.text();
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get("location");
            assert.ok(location);
            return follow(new URL(location, url), remaining - 1);
          }
          assert.equal(response.status, 200, `${row.source} -> ${url.pathname}`);
          assert.ok(
            !body.includes("NEXT_HTTP_ERROR_FALLBACK;404"),
            `streamed 404: ${url.pathname}`,
          );
          const expectedDestination =
            process.env["EGGHEAD_FREE_MODE"] === "1" && row.destination === "/pricing"
              ? "/courses"
              : row.destination;
          assert.equal(url.pathname, new URL(expectedDestination, base).pathname, row.source);
          const renderedCards = assertNonemptySearch(body, url);
          if (renderedCards !== undefined) {
            t.diagnostic(
              JSON.stringify({
                liveSearch: {
                  source: row.source,
                  destination: url.pathname + url.search,
                  kind: url.searchParams.has("instructor") ? "instructor" : "topic",
                  renderedCards,
                  status: response.status,
                },
              }),
            );
          }
          return;
        }
        return follow(new URL(candidatePath(row.source), base), 8);
      });
    }
  });
}

// Unlike the destination probe above, this starts at the real source URL on a
// candidate build. It never simulates the proxy before making its HTTP request.
const graphProofBase = process.env["EGGHEAD_REDIRECT_GRAPH_PROOF_BASE"];
if (graphProofBase) {
  const base = new URL(graphProofBase);
  assert.ok(base.protocol === "https:" || base.protocol === "http:");
  const { parentCourseSources } = await readContentGapAccounting();
  const parents = new Set(parentCourseSources);
  const rows = CONTENT_GAP_REDIRECTS.toSorted((a, b) => a.source.localeCompare(b.source));
  const selected = [
    ...rows.filter((r) => r.destination === "/").slice(0, 5),
    ...rows.filter((r) => r.destination === "/pricing"),
    ...rows.filter((r) => r.destination.startsWith("/q/")).slice(0, 10),
    ...rows.filter((r) => r.destination.startsWith("/q?instructor=")).slice(0, 5),
    ...rows.filter((r) => r.destination === "/courses" || r.destination === "/q"),
    ...rows.filter((r) => parents.has(r.source)).slice(0, 5),
    ...rows
      .filter(
        (r) =>
          !parents.has(r.source) &&
          r.destination !== "/" &&
          r.destination !== "/courses" &&
          r.destination !== "/pricing" &&
          !r.destination.startsWith("/q"),
      )
      .slice(0, 22),
  ];
  assert.equal(selected.length, 50);
  assert.equal(new Set(selected.map((r) => r.source)).size, 50);
  const controls = Object.keys(nativeGraph.nativeRedirects)
    .toSorted()
    .filter((source) => predictedChains(source).some((chain) => chain.length === 3));
  // Exercise all five two-hop native predecessors in the current sparse fixture.
  assert.equal(controls.length, 5);
  function normalizedPath(path: string) {
    const url = new URL(path, base);
    url.searchParams.sort();
    return url.pathname + (url.searchParams.size ? `?${url.searchParams.toString()}` : "");
  }
  void describe("runtime graph equals fixture prediction", { concurrency: 5 }, () => {
    for (const row of [
      ...selected.flatMap(({ source }) => [
        { source, kind: "sample" },
        { source: `${source}/`, kind: "trailing-slash sample" },
      ]),
      ...controls.map((source) => ({ source, kind: "native alias control" })),
    ]) {
      void test(`runtime graph ${row.kind}: ${row.source}`, async (t) => {
        const expected = predictedChains(row.source).map((chain) => chain.map(normalizedPath));
        const observed = [normalizedPath(row.source)];
        const statuses: number[] = [];
        const locations: string[] = [];
        async function follow(url: URL, remaining: number): Promise<void> {
          assert.equal(url.origin, base.origin);
          const response = await readOnlyRequest(url);
          const body = await response.text();
          statuses.push(response.status);
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            assert.ok(remaining > 1, `runtime exceeds fixture's two-hop limit: ${row.source}`);
            const location = response.headers.get("location");
            assert.ok(location);
            const nextUrl = new URL(location, url);
            assert.ok(
              nextUrl.origin === base.origin || nextUrl.origin === EGGHEAD_ORIGIN,
              `off-origin runtime redirect: ${nextUrl}`,
            );
            if (!firstMatch(redirects, url.pathname) && contentGapDestination(url.pathname)) {
              assert.equal(nextUrl.origin, EGGHEAD_ORIGIN);
              assert.equal(response.status, 307);
              assert.equal(response.headers.get("cache-control"), "no-store");
            }
            locations.push(nextUrl.toString());
            observed.push(normalizedPath(nextUrl.pathname + nextUrl.search));
            // Inspect the real Location first, then keep transport on this
            // candidate: the public canonical host may not run this code yet.
            return follow(new URL(nextUrl.pathname + nextUrl.search, base), remaining - 1);
          }
          assert.equal(response.status, 200, `${row.source} -> ${url.pathname}`);
          assert.ok(!body.includes("NEXT_HTTP_ERROR_FALLBACK;404"), `streamed 404: ${row.source}`);
          assert.ok(
            expected.some((chain) => JSON.stringify(chain) === JSON.stringify(observed)),
            `runtime/fixture mismatch: ${row.source}: ${JSON.stringify({ expected, observed })}`,
          );
          // Routing is proven against the candidate server. Its minimal local
          // SQL fallback is not the deployed search catalog: validate search
          // cards on the explicit live proof base when one is supplied.
          const searchProofUrl = new URL(url.pathname + url.search, proofBase ?? base);
          let searchBody = body;
          if (
            (url.pathname === "/q" || url.pathname.startsWith("/q/")) &&
            searchProofUrl.origin !== base.origin
          ) {
            const searchResponse = await readOnlyRequest(searchProofUrl);
            assert.equal(searchResponse.status, 200);
            searchBody = await searchResponse.text();
            assert.ok(!searchBody.includes("NEXT_HTTP_ERROR_FALLBACK;404"));
          }
          const renderedCards = assertNonemptySearch(searchBody, searchProofUrl);
          t.diagnostic(
            JSON.stringify({
              runtimeGraph: {
                source: row.source,
                kind: row.kind,
                expected,
                observed,
                hops: observed.length - 1,
                statuses,
                locations,
                renderedCards,
                searchProofOrigin: renderedCards === undefined ? undefined : searchProofUrl.origin,
              },
            }),
          );
          return;
        }
        return follow(new URL(row.source, base), 3);
      });
    }
  });
}

// Raw HTTP preserves the request target: WHATWG URL construction would erase
// dot segments or backslashes before Next could exercise its own normalization.
const rawHttpProofBase = process.env["EGGHEAD_REDIRECT_RAW_HTTP_BASE"];
if (rawHttpProofBase) {
  const base = new URL(rawHttpProofBase);
  assert.equal(base.protocol, "http:");
  assert.equal(base.hostname, "127.0.0.1", "raw proof must target the owned loopback server");
  async function rawRequest(path: string): Promise<{
    status: number;
    location: string | undefined;
    streamed404: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const request = httpGet(
        {
          hostname: base.hostname,
          port: base.port,
          path,
          headers: { "User-Agent": "Egghead-Desk-Redirect-Proof/1.0 (+https://egghead.io)" },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("error", reject);
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              location: response.headers.location,
              streamed404: body.includes("NEXT_HTTP_ERROR_FALLBACK;404"),
            }),
          );
        },
      );
      request.setTimeout(45_000, () => request.destroy(new Error("raw HTTP proof timed out")));
      request.on("error", reject);
    });
  }
  const boundaryRows = [
    {
      source: "/FOREVER/",
      category: "case variant",
      paths: ["/FOREVER/", "/FOREVER"],
      statuses: [308, 404],
    },
    {
      source: "/Forever/",
      category: "case variant",
      paths: ["/Forever/", "/Forever"],
      statuses: [308, 404],
    },
    {
      source: "/unmapped-slash-control/",
      category: "unmapped slash control",
      paths: ["/unmapped-slash-control/", "/unmapped-slash-control"],
      statuses: [308, 404],
    },
    { source: "/for%2Eever", category: "encoded dot", paths: ["/for%2Eever"], statuses: [404] },
    {
      source: "/%2e-not-a-gap",
      category: "encoded dot",
      paths: ["/%2e-not-a-gap"],
      statuses: [404],
    },
    {
      source: "/for\\ever",
      category: "backslash",
      paths: ["/for\\ever", "/for/ever"],
      statuses: [308, 404],
    },
    { source: "/for%5Cever", category: "backslash", paths: ["/for%5Cever"], statuses: [404] },
    {
      source: "/api/auth/callback/github",
      category: "auth callback",
      paths: ["/api/auth/callback/github"],
      statuses: [404],
    },
    {
      source: "/api/auth/callback/github/",
      category: "auth callback",
      paths: ["/api/auth/callback/github/", "/api/auth/callback/github"],
      statuses: [308, 404],
    },
  ];
  void describe("owned HTTP boundary behavior", { concurrency: 1 }, () => {
    for (const row of boundaryRows) {
      void test(`raw HTTP ${row.category}: ${row.source}`, async (t) => {
        const observed = [row.source];
        const statuses: number[] = [];
        async function follow(index: number): Promise<void> {
          const path = row.paths[index];
          assert.ok(path);
          const response = await rawRequest(path);
          statuses.push(response.status);
          assert.equal(response.status, row.statuses[index], path);
          const next = row.paths[index + 1];
          if (next) {
            assert.ok(response.location);
            const target = new URL(response.location, base);
            assert.ok(target.origin === base.origin || target.origin === EGGHEAD_ORIGIN);
            assert.equal(target.pathname + target.search, next);
            observed.push(next);
            return follow(index + 1);
          } else {
            assert.equal(
              response.location,
              undefined,
              "unmapped terminal must not redirect into the map",
            );
            assert.equal(response.streamed404, false, "expected an actual 404, not a streamed 200");
          }
        }
        await follow(0);
        assert.deepEqual(observed, row.paths);
        assert.deepEqual(statuses, row.statuses);
        t.diagnostic(
          JSON.stringify({
            runtimeBoundary: {
              category: row.category,
              source: row.source,
              observed,
              statuses,
              hops: observed.length - 1,
            },
          }),
        );
      });
    }
  });
}
