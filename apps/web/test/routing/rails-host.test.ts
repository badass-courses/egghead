import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  unstable_doesMiddlewareMatch,
  unstable_getResponseFromNextConfig,
} from "next/experimental/testing/server";
import { NextRequest } from "next/server";

import nextConfig from "../../next.config";
import { describeResponse, replay } from "../../scripts/rails-host-replay";
import { config, proxy } from "../../src/proxy";
import { LEGACY_REDIRECTS } from "../../src/routing/legacy-redirects";
import { railsHostRoute } from "../../src/routing/rails-host";
import { ROUTE_INVENTORY } from "../../src/routing/route-inventory";
import { firstMatch, redirectIdFor, redirects, resolveAppRoute } from "./route-table";

const legacyHost = "app.egghead.io";
const currentHost = "egghead.io";
const nonLegacyHosts = [currentHost, "beta.egghead.io", "unrelated.example"];
const request = (path: string, method = "GET", host = legacyHost) =>
  new NextRequest(`https://${host}${path}`, { method, headers: { host } });

void test("Next reserves the legacy host for the host map, including trailing slashes", async () => {
  const path = "/users/123/?user_token=fake";
  await Promise.all(
    [legacyHost, ...nonLegacyHosts].map(async (host) => {
      const url = `https://${host}${path}`;
      const headers = { host };
      const response = await unstable_getResponseFromNextConfig({ url, headers, nextConfig });
      assert.equal(response.status, host === legacyHost ? 200 : 308);
      assert.equal(
        unstable_doesMiddlewareMatch({ config, url, headers, nextConfig }),
        true, // Public page requests also run the finite content-gap lookup.
      );
    }),
  );
  assert.equal(proxy(request(path, "GET", currentHost)).headers.get("x-middleware-next"), "1");
});

void test("legacy page redirects go straight to a real canonical route without credentials", () => {
  const pages = [
    ["/", "/"],
    ["/robots.txt", "/robots.txt"],
    ["/profile", "/profile"],
    ["/users/123/", "/profile"],
    ["/users/password/edit", "/login"],
    ["/users/sign_in", "/login"],
    ["/users/sign_up", "/pricing"],
    ["/lessons/example-lesson", "/lessons/example-lesson"],
    ["/playlists/example-course", "/playlists/example-course"],
    ["/series/example-course", "/series/example-course"],
    ["/articles", "/blog"],
    ["/articles/example-article", "/articles/example-article"],
    ["/browse/lessons/javascript", "/q/javascript"],
    ["/search", "/q"],
  ] as const;
  for (const [from, to] of pages) {
    const response = proxy(request(`${from}?token=fake&next=https://example.test`, "HEAD"));
    assert.equal(response.status, 301, from);
    assert.equal(response.headers.get("location"), `https://egghead.io${to}`, from);
    assert.ok(resolveAppRoute(to), to);
  }
  assert.equal(proxy(request("/users/sign_in", "POST")).status, 405);
});

void test("the open source article reaches its new address through the canonical site", () => {
  const path = "/articles/get-started-contributing-to-javascript-open-source";
  const location = proxy(request(path)).headers.get("location");
  assert.equal(location, `https://egghead.io${path}`);
  assert.equal(
    firstMatch(redirects, location)?.destination,
    "/get-started-contributing-to-java-script-open-source~wxufb",
  );
});

void test("every named legacy article reaches its own redirect rule", () => {
  for (const { id, source, destination } of LEGACY_REDIRECTS) {
    if (!source.startsWith("/articles/") || source.includes(":")) continue;
    for (const method of ["GET", "HEAD"]) {
      const response = proxy(request(`${source}/?token=fake`, method));
      assert.equal(response.status, 301, source);
      const location = response.headers.get("location");
      assert.equal(location, `https://egghead.io${source}`, source);
      const match = firstMatch(redirects, location);
      assert.ok(match, source);
      assert.equal(redirectIdFor(match.rule), id, source);
      assert.equal(match.destination, destination, source);
    }
  }
});

for (const [from, to, status] of [
  ["/gifts", "/gifts/claim", 307],
  ["/gifts/sample", "/gifts/claim", 307],
  ["/gifts/claim/sample", "/gifts/claim", 307],
  ["/instructors", "/instructors", 301],
  ["/instructors/example-name", "/instructors/example-name", 301],
  ["/browse", "/q", 301],
  ["/browse/lessons", "/q", 301],
  ["/browse/lessons/Vue.js", "/q/Vue.js", 301],
  ["/playlists", "/courses", 301],
  ["/users/edit", "/profile", 301],
  ["/about", "/", 301],
] as const) {
  void test(`legacy ${from} sends only GET and HEAD to ${to}`, () => {
    for (const method of ["GET", "HEAD"]) {
      const response = proxy(request(`${from}/?discard=yes`, method));
      assert.equal(response.status, status);
      assert.equal(response.headers.get("location"), `https://egghead.io${to}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    }
    const post = proxy(request(from, "POST"));
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("location"), null);
  });
}

for (const [from, to, status] of [
  ["/pricing", "/pricing", 301],
  ["/pricing/annual", "/pricing", 301],
  ["/signup", "/pricing", 301],
  ["/course_passes/new", "/pricing", 301],
  ["/membership", "/profile", 301],
  ["/subscription", "/profile", 301],
  ["/card", "/profile", 301],
  ["/favorites", "/profile", 301],
  ["/watch_later", "/profile", 301],
  ["/invoice", "/invoices", 307],
  ["/invoice/sample-code", "/invoices", 307],
  ["/invoices", "/invoices", 301],
  ["/users/edit_password", "/login", 301],
  ["/users/confirmation", "/login", 301],
  ["/users/confirmation/new", "/login", 301],
  ["/users/unlock", "/login", 301],
  ["/users/unlock/new", "/login", 301],
  ["/users/auth/github", "/login", 301],
  ["/users/auth/github/callback", "/login", 301],
  ["/ask", "/contact", 307],
  ["/pay/sample-code", "/contact", 307],
  ["/payment_requests/sample-code/accept", "/contact", 307],
  ["/sales_quotes/sample-code", "/contact", 307],
  ["/stories", "/success-stories", 301],
  ["/favicon.ico", "/favicon.ico", 301],
  ["/sitemap.xml.gz", "/sitemap.xml", 301],
  ["/video-sitemap.xml", "/sitemap.xml", 301],
  ["/series", "/courses", 301],
  ["/courses/for", "/courses", 301],
  ["/courses/for/react", "/q/react", 301],
  ["/technologies", "/q", 301],
  ["/technologies/react", "/q/react", 301],
  ["/technologies/react/series", "/q/react", 301],
  ["/tags", "/q", 301],
  ["/tags/Vue.js", "/q/Vue.js", 301],
  ["/community", "/q", 301],
  ["/community/resources", "/q", 301],
  ["/redux-1", "/courses/getting-started-with-redux", 301],
  ["/redux-2", "/courses/building-react-applications-with-idiomatic-redux", 301],
  ["/video", "/lessons", 301],
  ["/videos", "/lessons", 301],
  ["/video/sample_Video-1", "/lessons", 301],
  ["/videos/sample", "/lessons", 301],
  ["/talks/example-talk", "/talks/example-talk", 301],
  ["/lessons/example-lesson/edit", "/lessons/example-lesson", 301],
  ["/courses/example-course/edit", "/courses/example-course", 301],
  ["/playlists/example-course/edit", "/playlists/example-course", 301],
  ["/articles/example-article/edit", "/articles/example-article", 301],
  ["/instructors/example-name/edit", "/instructors/example-name", 301],
  ["/talks/example-talk/edit", "/talks/example-talk", 301],
  ["/podcasts/example-episode/edit", "/podcasts/example-episode", 307],
  ["/lessons/example-lesson/comments/12/mute", "/lessons/example-lesson", 301],
  ["/lessons/example-lesson/comments/12/unmute", "/lessons/example-lesson", 301],
  // The lesson moved, so its subpages go straight to the new address.
  [
    "/lessons/react-creating-a-d3-force-layout-in-react/comments/12/mute",
    "/creating-a-d3-force-layout-in-react-eba76101",
    308,
  ],
] as const) {
  void test(`an old link to ${from} still leads to a page`, () => {
    for (const path of [from, `${from}/`]) {
      for (const method of ["GET", "HEAD"]) {
        const response = proxy(request(`${path}?token=discard`, method));
        assert.equal(response.status, status, path);
        assert.equal(response.headers.get("location"), `https://egghead.io${to}`, path);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      }
    }
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const response = proxy(request(from, method));
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("location"), null);
    }
    assert.ok(resolveAppRoute(to), to);
  });
}

void test("an open sign-in page from the old site says where to get a new link", async () => {
  const response = proxy(request("/token", "POST"));
  assert.equal(response.status, 410);
  assert.match(await response.text(), /https:\/\/egghead\.io\/login/);
});

void test("gift details stay out of headers, bodies, logs and the replay report", async (t) => {
  const log = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) => t.mock.method(console, level, () => {}).mock,
  );
  for (const path of ["/gifts/sample-code", "/gifts/claim/sample-code"]) {
    for (const method of ["GET", "HEAD", "POST"]) {
      const response = proxy(request(`${path}?code=sample-code`, method));
      assert.doesNotMatch(JSON.stringify([...response.headers]), /sample-code/);
      assert.equal(response.body, null);
    }
  }
  const report = await replay(sampleRequest("/gifts/claim/sample-code"));
  assert.doesNotMatch(JSON.stringify(report), /sample-code/);
  assert.ok(log.every((entry) => entry.callCount() === 0));
});

void test("browse accepts dots only inside a tag and leaves unrelated paths unmapped", () => {
  for (const tag of [".", "..", ".vue", "vue.", "vue..js", "..%2fadmin", "one%2Ftwo", "%2e%2e"]) {
    assert.equal(railsHostRoute(`/browse/x/${tag}`).kind, "unmapped");
  }
  for (const path of [
    "/browse/x/..%2fadmin",
    "/browse/x/one%2Ftwo",
    "/admin",
    "/admin/example",
    "/tags/one%2Ftwo",
    "/technologies/one/two",
    "/downloads",
    "/users/auth/example",
    "/gifts-other",
  ]) {
    const response = proxy(request(path));
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("location"), null);
  }
  assert.equal(proxy(request("/instructors/example/feed")).status, 410);
});

void test("password reset redirects discard reset tokens and the entire query", () => {
  for (const path of ["/users/password/new", "/users/password/edit"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = proxy(
        request(
          `${path}?reset_password_token=fake-reset&token=fake&next=https://example.test`,
          method,
        ),
      );
      assert.equal(response.status, 301);
      assert.equal(response.headers.get("location"), "https://egghead.io/login");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    }
  }
});

void test("non-legacy Host ignores a spoofed legacy X-Forwarded-Host", () => {
  for (const host of nonLegacyHosts) {
    for (const path of ["/users/password/edit", "/lessons/pro_feed", "/token/fake", "/s/abc123"]) {
      const url = `https://${host}${path}`;
      const headers = { host, "x-forwarded-host": legacyHost };
      const response = proxy(new NextRequest(url, { headers }));
      assert.equal(response.headers.get("x-middleware-next"), "1");
      assert.equal(response.headers.get("location"), null);
      assert.equal(
        unstable_doesMiddlewareMatch({ config, url, headers, nextConfig }),
        unstable_doesMiddlewareMatch({ config, url, headers: { host }, nextConfig }),
      );
    }
  }
});

void test("public RSS aliases serve the existing CourseBuilder feed on the legacy host", () => {
  for (const path of ["/feed", "/feed.rss", "/lessons/feed", "/lessons/feed.rss"]) {
    assert.equal(proxy(request(path)).headers.get("x-middleware-next"), "1", path);
    assert.ok(["/feed", "/lessons/feed"].includes(resolveAppRoute(path) ?? ""), path);
    assert.equal(
      proxy(request(`${path}/`)).headers.get("x-middleware-rewrite"),
      `https://${legacyHost}${path}`,
    );
    assert.equal(
      proxy(request(`${path}?discard=yes`)).headers.get("x-middleware-rewrite"),
      `https://${legacyHost}${path}`,
    );
  }
});

void test("member feeds are gone only on the legacy host and never repeat tokens", () => {
  const feeds = [
    "/lessons/pro_feed",
    "/courses/example/course_feed",
    "/playlists/example/playlist_feed",
    "/instructors/example/feed",
  ] as const;
  for (const path of feeds) {
    assert.equal(resolveAppRoute(`${path}.rss`), resolveAppRoute(path));
    for (const host of nonLegacyHosts) {
      for (const suffix of ["", ".rss", ".rss/"]) {
        assert.equal(
          proxy(request(`${path}${suffix}?user_token=fake`, "GET", host)).headers.get(
            "x-middleware-next",
          ),
          "1",
        );
      }
    }
    for (const response of [
      proxy(request(`${path}?user_token=fake`)),
      proxy(request(`${path}.rss?user_token=fake`, "HEAD")),
      proxy(request(`${path}.rss/?user_token=fake`)),
    ]) {
      assert.equal(response.status, 410, path);
      assert.equal(response.headers.get("location"), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.body, null);
    }
  }
});

void test("a short link reaches the page that looks it up, without its query", () => {
  for (const [path, seen] of [
    ["/s/abc123", null],
    ["/s/abc123/", "/s/abc123"],
    ["/s/abc123?user_token=fake", "/s/abc123"],
    ["/s/%21", null],
  ] as const) {
    for (const method of ["GET", "HEAD"]) {
      const response = proxy(request(path, method));
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("location"), null);
      const rewrite = response.headers.get("x-middleware-rewrite");
      assert.equal(rewrite, seen && `https://${legacyHost}${seen}`, path);
      assert.equal(response.headers.get("x-middleware-next"), seen ? null : "1", path);
    }
  }
  assert.equal(proxy(request("/s/abc123", "POST")).status, 405);
  assert.equal(proxy(request("/s/abc123/more")).status, 404);
  assert.equal(proxy(request("/s")).status, 404);
  assert.equal(resolveAppRoute("/s/abc123"), "/s/[code]");
});

void test("company sign-on is gone only on the legacy host", () => {
  const samples = ROUTE_INVENTORY.filter(
    ({ disposition }) => disposition.class === "build" && disposition.lane === "saml-sso",
  ).map(({ sample }) => sample);
  for (const path of [
    "/saml-login",
    "/saml-consume",
    "/saml-metadata/",
    "/saml_sessions/example/saml_metadata",
    ...samples,
  ]) {
    assert.deepEqual(railsHostRoute(path), { kind: "retire", reason: "saml" });
    for (const method of ["GET", "HEAD", "POST"]) {
      const response = proxy(request(`${path}?discard=yes`, method));
      assert.equal(response.status, 410, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("location"), null);
      if (method === "HEAD") assert.equal(response.body, null);
      assert.equal(proxy(request(path, method, currentHost)).headers.get("x-middleware-next"), "1");
    }
  }
  assert.equal(proxy(request("/saml-login-other")).status, 404);
});

for (const path of [
  "/stripe_events",
  "/stripe_events.json",
  "/webhooks/stripe",
  "/cio_events/unsubscribe",
  "/kit/webhook",
  "/convertkit_events/example",
  "/kcd_convertkit_events/example",
]) {
  void test(`the legacy host asks senders to retry ${path} without redirecting`, async () => {
    const before = await unstable_getResponseFromNextConfig({
      url: `https://${legacyHost}${path}/`,
      headers: { host: legacyHost },
      nextConfig,
    });
    assert.equal(before.headers.get("location"), null);
    for (const method of ["GET", "POST"]) {
      const response = proxy(request(`${path}/?discard=yes`, method));
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("retry-after"), "300");
      assert.equal(response.headers.get("location"), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(proxy(request(path, method, currentHost)).headers.get("x-middleware-next"), "1");
    }
  });
}

void test("Rails tokens and APIs never fall through to CourseBuilder", async () => {
  await Promise.all(
    ["/token/private-link", "/oauth/authorize", "/api/v1/users/send_token", "/graphql"].map(
      async (path) => {
        const response = proxy(request(`${path}?redirect_uri=https://example.test`));
        assert.equal(response.status, 410, path);
        assert.equal(response.headers.get("location"), null);
        assert.doesNotMatch(await response.text(), /private-link|example\.test/);
      },
    ),
  );
  for (const path of [
    "/stripe_events/other",
    "/kit/webhook-other",
    "/api/auth/session",
    "/lessons/%2f%2fexample.test",
  ]) {
    const response = proxy(request(path));
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get("location"), null);
  }
});

function sampleRequest(path: string) {
  return `GET\t${path}\t1\t1`;
}

void test("the old host forwards podcast pages but leaves other subpages alone", () => {
  const path = "/podcasts/example-episode";
  assert.deepEqual(railsHostRoute("/podcasts"), {
    kind: "redirect",
    location: "https://egghead.io/podcasts",
    status: 307,
  });
  for (const method of ["GET", "HEAD"]) {
    const response = proxy(request(`${path}/?discard=yes`, method));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `https://egghead.io${path}`);
  }
  assert.equal(proxy(request("/podcasts/new")).status, 404);
  assert.equal(proxy(request(path, "POST")).status, 405);
  assert.equal(proxy(request(path, "GET", currentHost)).headers.get("location"), null);
  for (const suffix of ["/other", "/other/edit", "%2Fedit", ".json"]) {
    assert.equal(proxy(request(path + suffix)).status, 404);
  }
});

const lessonTargets = [
  "/combine-deep-seek-r1-reasoning-with-gpt-3-5-turbo-for-the-cheapest-fastest-and-best-ai~24oy1",
  "/configure-a-vite-react-type-script-application-on-a-basic-nitro-server~17qxf",
  "/let-ai-watch-your-screen-build-next-js-pages-with-ai-studios-stream-realtime~5fcvt",
  "/karabiner-rethinking-right-click-as-a-macro-command-center~targ7",
  "/easy-mcp-server-setup-in-cursor-ide-with-bundled-executables~zrhl5",
  "/automate-creating-a-local-react-project-git-hub-repository-and-live-hosted-demo-in-a-single-command~e9esz",
  "/build-mcp-tools-using-project-context-for-custom-cursor-ide-automation~ites0",
];

const publicForwards = [
  ["/courses/manage-styles-in-react-with-styled-components", "/q?q=styled+components", 307],
  ["/playlists/manage-styles-in-react-with-styled-components", "/q?q=styled+components", 307],
  ["/courses/build-an-elm-application-with-style-elements", "/q/elm", 307],
  ["/playlists/build-an-elm-application-with-style-elements", "/q/elm", 307],
  ["/courses/getting-started-with-eleventy-53c2", "/q/eleventy", 307],
  ["/playlists/getting-started-with-eleventy-53c2", "/q/eleventy", 307],
  ["/courses/use-webpack-2-for-production-javascript-applications", "/q/webpack", 307],
  ["/playlists/use-webpack-2-for-production-javascript-applications", "/q/webpack", 307],
  ["/courses/use-typescript-to-develop-react-applications", "/q/typescript", 307],
  ["/playlists/use-typescript-to-develop-react-applications", "/q/typescript", 307],
  [
    "/lessons/react-creating-a-d3-force-layout-in-react",
    "/creating-a-d3-force-layout-in-react-eba76101",
    308,
  ],
  ...lessonTargets.flatMap((to) => {
    const from = to.slice(0, to.indexOf("~"));
    return [[from, to, 308] as const, [`/lessons${from}`, to, 308] as const];
  }),
] as const;

void describe("old content addresses on both hosts", () => {
  for (const [from, to, status] of publicForwards) {
    void test(`${from} goes to ${to} in one hop`, () => {
      const query = "ref=a%2Bb&ref=two&empty=";
      for (const path of [from, `${from}/`]) {
        assert.equal(firstMatch(redirects, path), undefined, "Next must leave this to the proxy");
        for (const method of ["GET", "HEAD"]) {
          const old = proxy(request(`${path}?discard=yes`, method));
          assert.equal(old.status, status);
          assert.equal(old.headers.get("location"), `https://egghead.io${to}`);

          const response = proxy(request(`${path}?${query}`, method, currentHost));
          assert.equal(response.status, status);
          const separator = to.includes("?") ? "&" : "?";
          assert.equal(
            response.headers.get("location"),
            `https://egghead.io${to}${separator}${query}`,
          );
        }
      }
      assert.equal(proxy(request(from, "POST")).status, 405);
      assert.equal(proxy(request(from, "POST", currentHost)).headers.get("location"), null);
      assert.equal(firstMatch(redirects, to), undefined);
      assert.equal(proxy(request(to, "GET", currentHost)).headers.get("location"), null);
      assert.ok(resolveAppRoute(to));
    });
  }

  void test("longer playlist names still use the course alias", () => {
    const slug = "getting-started-with-eleventy-53c2-extra";
    for (const suffix of ["", "/"]) {
      assert.equal(
        firstMatch(redirects, `/playlists/${slug}${suffix}`)?.destination,
        `/courses/${slug}`,
      );
    }
  });

  void test("capitalized names go straight to the same page on both hosts", () => {
    for (const [path, to, status] of [
      ["/playlists/Getting-Started-With-Eleventy-53c2", "/q/eleventy", 307],
      [
        "/lessons/REACT-CREATING-A-D3-FORCE-LAYOUT-IN-REACT/",
        "/creating-a-d3-force-layout-in-react-eba76101",
        308,
      ],
    ] as const) {
      assert.equal(firstMatch(redirects, path), undefined);
      for (const host of [legacyHost, currentHost]) {
        const response = proxy(request(path, "GET", host));
        assert.equal(response.status, status);
        assert.equal(response.headers.get("location"), `https://egghead.io${to}`);
      }
    }
  });

  void test("the query named by a search forward wins over an incoming q", () => {
    const response = proxy(
      request(
        "/courses/manage-styles-in-react-with-styled-components?ref=mail&q=old&q=older",
        "GET",
        currentHost,
      ),
    );
    const location = new URL(response.headers.get("location") ?? "");
    assert.deepEqual(location.searchParams.getAll("q"), ["styled components"]);
    assert.equal(location.searchParams.get("ref"), "mail");
  });
});

function redirect(location: string, status = 302) {
  return new Response(null, { status, headers: { location } });
}

void describe("legacy address replay", () => {
  void test("reports the final addresses offline", async () => {
    const podcast = "/podcasts/example-episode";
    const forwards = [...publicForwards, [podcast, podcast, 307] as const];
    const input = forwards.map(([from]) => sampleRequest(from)).join("\n");
    const { rows } = await replay(input);
    const byPath = new Map(rows.map((row) => [row.path, row]));
    for (const [from, to, status] of forwards) {
      const row = byPath.get(from);
      assert.equal(row?.kind, "redirect", from);
      assert.equal(row.status, status, from);
      assert.equal(row.target, `https://egghead.io${to}`, from);
    }
  });

  void test("checks the search specified by the rule on the chosen origin", async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      calls.push(url.href);
      return new Response();
    });
    const path = "/playlists/manage-styles-in-react-with-styled-components";
    const result = await replay(sampleRequest(path), "https://example.test");
    assert.equal(result.complete, true);
    assert.deepEqual(calls, ["https://example.test/q?q=styled+components"]);
  });

  for (const [path, kind] of [
    ["/gifts/sample-code", "redirect"],
    ["/Gifts/sample-code", "no rule"],
    ["/gifts%2Fsample-code", "no rule"],
  ] as const) {
    void test(`masks ${path} in the report without changing its route`, async () => {
      const result = await replay(sampleRequest(path));
      assert.equal(result.rows[0]?.kind, kind);
      assert.equal(result.rows[0]?.path, "/gifts");
      assert.doesNotMatch(JSON.stringify(result), /sample-code/);
    });
  }

  for (const [line, kind] of [
    ["GET\t/missing.txt\t1\t1", "no rule"],
    ["POST\t/login\t1\t1", "no rule"],
    ["POST\t/stripe_events.json\t1\t1", "retry"],
  ] as const) {
    void test(`${line} requires review even with a single caller`, async (t) => {
      const get = t.mock.method(globalThis, "fetch", async () => new Response());
      const result = await replay(line, "https://example.test");
      assert.equal(result.rows[0]?.kind, kind);
      assert.equal(result.exitCode, 2);
      assert.equal(result.complete, false);
      assert.equal(get.mock.callCount(), 0);
    });
  }

  void test("only a checked replay can pass", async (t) => {
    const get = t.mock.method(globalThis, "fetch", async () => new Response());
    const input = sampleRequest("/courses/sample");
    const offline = await replay(input);
    assert.equal(offline.complete, false);
    assert.equal(offline.exitCode, 1);
    assert.equal(get.mock.callCount(), 0);
    const checked = await replay(input, "https://example.test");
    assert.equal(checked.complete, true);
    assert.equal(checked.exitCode, 0);
    assert.equal(get.mock.callCount(), 1);
  });

  void test("refuses the legacy origin before sending any requests", async (t) => {
    const get = t.mock.method(globalThis, "fetch", async () => new Response());
    await Promise.all(
      ["https://app.egghead.io", "http://APP.egghead.io.:8080"].map((origin) =>
        assert.rejects(replay("GET\t/login\t1\t1", origin)),
      ),
    );
    assert.equal(get.mock.callCount(), 0);
  });

  void test("runs the command through a symlinked checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-"));
    try {
      symlinkSync(fileURLToPath(new URL("../../", import.meta.url)), join(dir, "web"));
      const file = join(dir, "sample.tsv");
      writeFileSync(file, "GET\t/missing.txt\t1\t1\n");
      const script = join(dir, "web/scripts/rails-host-replay.ts");
      const result = spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), script, file],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stdout, /"complete": false/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void test("runs the proxy offline in request order and preserves method differences", async (t) => {
    const get = t.mock.method(globalThis, "fetch", async () => new Response());
    const result = await replay(
      [
        "POST\t/users/sign_in\t2\t1",
        "GET\t/unknown.txt\t9\t1",
        "HEAD\t/users/sign_in\t5\t2",
        "GET\t/lessons/feed.rss\t4\t1",
        "GET\t/s/sample\t3\t2",
        "POST\t/stripe_events.json\t1\t1",
      ].join("\r\n"),
    );
    assert.equal(get.mock.callCount(), 0);
    assert.equal(result.checkedTargets, 0);
    assert.equal(result.exitCode, 2);
    assert.deepEqual(
      result.rows.map(({ kind, status }) => [kind, status]),
      [
        ["no rule", 404],
        ["redirect", 301],
        ["feed", 200],
        ["page", 200],
        ["no rule", 405],
        ["retry", 503],
      ],
    );
    assert.deepEqual(result.rows[1], {
      method: "HEAD",
      path: "/users/sign_in",
      requests: 5,
      callersAtLeast: 2,
      kind: "redirect",
      status: 301,
      target: "https://egghead.io/login",
    });
  });

  void test("a page passed through the proxy still needs its target checked", () => {
    assert.deepEqual(describeResponse("/example", new Response()), {
      kind: "page",
      status: 200,
      target: "/example",
    });
  });

  void test("checks the feed path selected by the proxy after removing the trailing slash", async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL) => {
      calls.push(url.pathname);
      return new Response();
    });
    const result = await replay(sampleRequest("/lessons/feed.rss/"), "https://example.test");
    assert.deepEqual(calls, ["/lessons/feed.rss"]);
    assert.equal(result.complete, true);
  });

  void test("a feed passed through the proxy can fail at the origin", async (t) => {
    const get = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
    const result = await replay("HEAD\t/lessons/feed.rss\t1\t1", "https://example.test");
    assert.equal(get.mock.callCount(), 1);
    assert.deepEqual(result.failedTargets, [
      { target: "https://example.test/lessons/feed.rss", status: 404 },
    ]);
    assert.equal(result.complete, false);
    assert.equal(result.exitCode, 1);
  });

  void test("reports every row and flags a missing rule with multiple callers", async () => {
    const result = await replay(
      "GET\t/missing/ADDRESS\t3\t2\nPOST\t/saml-consume\t2\t2\nGET\t/token/TOKEN\t1\t1\n",
    );
    assert.equal(result.exitCode, 2);
    assert.deepEqual(
      result.rows.map(({ kind }) => kind),
      ["no rule", "gone", "gone"],
    );
  });

  void test("stops before any checks and reports only the bad line number", async (t) => {
    const get = t.mock.method(globalThis, "fetch", async () => new Response());
    const invalidLines = [
      "",
      "GET\t/test\t2",
      "GET\t/test\t2\t1\textra",
      "GET\t/test?discard=yes\t1\t1",
      "GET\t//example.test/x\t1\t1",
      "GET\t/test#fragment\t1\t1",
      sampleRequest("/browse/x/."),
      sampleRequest("/browse/x/.."),
      sampleRequest("/browse/x/%2e%2e"),
      "GET\ttest\t1\t1",
      "get\t/test\t1\t1",
      "GET\t/test\t0\t0",
      "GET\t/test\t1\t2",
      "GET\t/test\t3.5\t2",
      "GET\t/test\t9007199254740992\t1",
      "GET\t/test\t1\t-1",
    ];
    await Promise.all(
      invalidLines.map((line) =>
        assert.rejects(replay(`GET\t/\t1\t1\n${line}\n`, "https://example.test"), {
          message: "Invalid input at line 2.",
        }),
      ),
    );
    assert.equal(get.mock.callCount(), 0);
  });

  const origin = "https://example.test";
  const start = "/courses/sample";
  const target = origin + start;

  void test("follows up to three same-origin redirects by GET without queries or fragments", async (t) => {
    const calls: string[] = [];
    const answers = [
      redirect("next?discard=yes", 301),
      redirect("/second#part", 303),
      redirect(origin + "/final", 308),
      new Response(),
    ];
    t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "manual");
      calls.push(url.href);
      return answers.shift();
    });
    const result = await replay(sampleRequest(start), origin);
    assert.deepEqual(calls, [
      target,
      origin + "/courses/next",
      origin + "/second",
      origin + "/final",
    ]);
    assert.deepEqual(result.followedRedirects, [{ target, finalPath: "/final" }]);
    assert.equal(result.complete, true);
  });

  void test("masks gift codes in the final path of a redirect", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: URL) =>
      url.pathname === start ? redirect("/Gifts%2fsample-code?discard=yes") : new Response(),
    );
    const result = await replay(sampleRequest(start), origin);
    assert.deepEqual(result.followedRedirects, [{ target, finalPath: "/gifts" }]);
    assert.doesNotMatch(JSON.stringify(result), /sample-code|discard/);
    assert.equal(result.exitCode, 0);
  });

  for (const [name, steps, reason] of [
    ["another host", ["//other.test/login"], "off-origin"],
    ["another port", ["https://example.test:8080/next"], "off-origin"],
    ["another scheme", ["http://example.test/next"], "off-origin"],
    ["a loop", ["/next", start + "?again=yes"], "loop"],
    ["a fourth redirect", ["/first", "/second", "/third", "/fourth"], "redirect limit"],
  ] as const) {
    void test(`reports ${name} without following it`, async (t) => {
      const calls: string[] = [];
      const locations = [...steps];
      t.mock.method(globalThis, "fetch", async (url: URL) => {
        calls.push(url.pathname);
        return redirect(locations.shift() ?? "/unexpected");
      });
      const result = await replay(sampleRequest(start), origin);
      assert.deepEqual(calls, [start, ...steps.slice(0, -1)]);
      assert.deepEqual(result.failedTargets, [{ target, status: 302, reason }]);
      assert.equal(result.exitCode, 1);
    });
  }

  void test("keeps the final status with the original target", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: URL) =>
      url.pathname === start ? redirect("/final") : new Response(null, { status: 404 }),
    );
    const result = await replay(sampleRequest(start), origin);
    assert.deepEqual(result.failedTargets, [{ target, status: 404 }]);
    assert.deepEqual(result.followedRedirects, [{ target, finalPath: "/final" }]);
  });

  for (const [name, path, answers, status] of [
    ["unauthorized feed", "/feed", [new Response(null, { status: 401 })], 401],
    ["course redirect to login", start, [redirect("/login?discard=yes")], 302],
    [
      "login after two redirects",
      start,
      [redirect("/next"), redirect("/profile"), redirect("/login/")],
      302,
    ],
  ] as const) {
    void test(`reports an unexpected sign-in as a failure for ${name}`, async (t) => {
      const pending = [...answers];
      t.mock.method(globalThis, "fetch", async () => pending.shift());
      const result = await replay(sampleRequest(path), origin);
      assert.deepEqual(result.signInRequired, []);
      assert.deepEqual(result.failedTargets, [
        { target: origin + path, status, reason: "sign-in-required" },
      ]);
      assert.equal(result.complete, false);
      assert.equal(result.exitCode, 1);
    });
  }

  void test("403 remains a failure even for the profile", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
    const result = await replay(sampleRequest("/profile"), origin);
    assert.deepEqual(result.failedTargets, [{ target: origin + "/profile", status: 403 }]);
    assert.deepEqual(result.signInRequired, []);
    assert.deepEqual(result.followedRedirects, []);
    assert.equal(result.exitCode, 1);
  });

  for (const status of [307, 401]) {
    void test(`lists sign-in separately for ${status}`, async (t) => {
      const calls: string[] = [];
      t.mock.method(globalThis, "fetch", async (url: URL) => {
        calls.push(url.pathname);
        return status === 401
          ? new Response(null, { status })
          : redirect("/login?callbackUrl=discard", status);
      });
      const result = await replay(sampleRequest("/profile"), origin);
      assert.deepEqual(calls, ["/profile"]);
      assert.deepEqual(result.signInRequired, [{ target: origin + "/profile", status }]);
      assert.deepEqual(result.failedTargets, []);
      assert.equal(result.exitCode, 0);
    });
  }

  void test("checks each target once by GET and retains failures alongside missing rules", async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "manual");
      calls.push(url.href);
      if (url.pathname === "/courses/sample") throw new Error("offline");
      return new Response(null, { status: url.pathname === "/login" ? 200 : 302 });
    });
    const input = [
      "GET\t/login\t5\t1",
      "HEAD\t/users/sign_in\t4\t1",
      "GET\t/courses/sample\t3\t1",
      "GET\t/articles/example\t2\t1",
      "POST\t/lessons/sample\t1\t1",
      "GET\t/feed\t1\t1",
    ].join("\n");
    const invalidOrigins = ["file:///", "https://example.test/?x=y", "https://example.test/sub"];
    await Promise.all(invalidOrigins.map((invalid) => assert.rejects(replay(input, invalid))));
    assert.deepEqual(calls, []);
    const result = await replay(input, "https://example.test");
    assert.equal(result.checkedTargets, 4);
    assert.equal(result.exitCode, 2);
    assert.equal(result.complete, false);
    assert.deepEqual(calls, [
      "https://example.test/login",
      "https://example.test/courses/sample",
      "https://example.test/articles/example",
      "https://example.test/feed",
    ]);
    assert.deepEqual(result.failedTargets, [
      { target: "https://example.test/courses/sample", status: "unavailable" },
      { target: "https://example.test/articles/example", status: 302 },
      { target: "https://example.test/feed", status: 302 },
    ]);
  });
});

const OLD_MAIL_PAGES = ["/unsubscribed", "/confirmed"];
const OLD_MAIL_HOSTS = [
  "egghead.io",
  "www.egghead.io",
  "egghead-web.vercel.app",
  "unrelated.example",
];
const askOldMail = (path: string, method = "GET", host = "egghead.io") => {
  const url = `https://${host}${path}`;
  assert.equal(
    unstable_doesMiddlewareMatch({ config, nextConfig, url, headers: { host } }),
    true,
    url,
  );
  return proxy(new NextRequest(url, { method, headers: { host } }));
};

void describe("links in mail sent before the move", () => {
  for (const path of [
    "/mailkick/subscriptions/TOKEN/unsubscribe",
    "/unsubscribed",
    "/confirm/TOKEN",
  ]) {
    void test(`legacy ${path} leads only readers to contact without the original details`, async () => {
      for (const method of ["GET", "HEAD"]) {
        const response = askOldMail(`${path}/?discard=yes`, method, legacyHost);
        assert.equal(response.status, 307);
        assert.equal(response.headers.get("location"), "https://egghead.io/contact");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      }
      for (const method of ["POST", "PUT", "DELETE"]) {
        const response = askOldMail(path, method, legacyHost);
        assert.equal(response.status, 405);
        assert.equal(response.headers.get("location"), null);
      }
      const result = await replay(`GET\t${path}\t1\t1`);
      assert.deepEqual(
        result.rows.map((row) => row.kind === "redirect" && row.target),
        ["https://egghead.io/contact"],
      );
    });
  }

  void test("go to the old app with the query exactly as it came", async () => {
    const queries = [
      "",
      "?cio_id=0a1b2c3d4e5f",
      "?cio_id=",
      "?from=weekly&to=none&cio_id=0a1b2c3d4e5f&link=https%3A%2F%2Fegghead.io%2Fcourses%3Fa%3D1%26b%3D2&utm_source=cio&utm_medium=email&utm_campaign=a+b%20c",
      // Order, repeats, empty names and escapes are not tidied up.
      "?to=b&from=a&to=c&&cio_id=&x&y=%2B%2f%E2%9C%93",
      "?_rsc=1&cio_id=0a1b2c3d4e5f",
    ];
    await Promise.all(
      OLD_MAIL_PAGES.flatMap((page) =>
        OLD_MAIL_HOSTS.flatMap((host) =>
          queries.map(async (query) => {
            const url = `https://${host}${page}${query}`;
            const before = await unstable_getResponseFromNextConfig({
              url,
              headers: { host },
              nextConfig,
            });
            assert.equal(before.headers.get("location"), null, "a Next redirect runs first");
            for (const method of ["GET", "HEAD"]) {
              const response = askOldMail(`${page}${query}`, method, host);
              assert.equal(response.status, 307, url);
              assert.equal(
                response.headers.get("location"),
                `https://beta.egghead.io${page}${query}`,
              );
              assert.equal(response.headers.get("cache-control"), "no-store");
              assert.equal(response.headers.get("referrer-policy"), "no-referrer");
              assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
              assert.equal(response.body, null);
            }
          }),
        ),
      ),
    );
  });

  void test("take one hop with a trailing slash or other capitals", () => {
    for (const page of OLD_MAIL_PAGES) {
      const capital = `/${page.charAt(1).toUpperCase()}${page.slice(2)}`;
      for (const path of [`${page}/`, capital, `${page.toUpperCase()}/`]) {
        assert.equal(firstMatch(redirects, path), undefined, path);
        const response = askOldMail(`${path}?cio_id=0a1b2c3d4e5f`);
        assert.equal(response.status, 307, path);
        assert.equal(
          response.headers.get("location"),
          `https://beta.egghead.io${page}?cio_id=0a1b2c3d4e5f`,
        );
      }
    }
  });

  void test("answer reads only", () => {
    for (const page of OLD_MAIL_PAGES) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const response = askOldMail(`${page}?cio_id=0a1b2c3d4e5f`, method);
        assert.equal(response.status, 405, method);
        assert.equal(response.headers.get("allow"), "GET, HEAD");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("location"), null);
      }
    }
  });

  void test("leave every other path alone, and app.egghead.io to its own table", () => {
    for (const path of [
      "/unsubscribed/other",
      "/confirmed/other",
      "/unsubscribed-other",
      "/other/confirmed",
      "/confirm/forever",
    ]) {
      assert.equal(askOldMail(path).headers.get("x-middleware-next"), "1", path);
    }
    for (const path of ["/confirm", "/confirm/membership"]) {
      assert.equal(firstMatch(redirects, path)?.destination, "/profile", path);
    }
    for (const page of [
      "/confirmed",
      "/confirm-other",
      "/unsubscribed/other",
      "/mailkick/subscriptions-other",
    ]) {
      const response = askOldMail(`${page}?cio_id=0a1b2c3d4e5f`, "GET", "app.egghead.io");
      assert.equal(response.status, 404, page);
      assert.equal(response.headers.get("location"), null);
    }
  });

  void test("write nothing to the log", (t) => {
    const lines = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) => t.mock.method(console, level, () => {}).mock,
    );
    for (const page of OLD_MAIL_PAGES) askOldMail(`${page}?cio_id=0a1b2c3d4e5f`);
    assert.deepEqual(
      lines.map((line) => line.callCount()),
      [0, 0, 0, 0, 0],
    );
  });
});

const INVOICES = ["/workshop/invoice", "/workshop/claude-code/invoice", "/workshop/cursor/invoice"];

void describe("links to a workshop invoice", () => {
  void test("reach the invoice's page here, in at most one hop and without the query", async () => {
    await Promise.all(
      INVOICES.flatMap((page) =>
        OLD_MAIL_HOSTS.flatMap((host) =>
          ["ch_1AbC", "py_1AbC"].map(async (id) => {
            const own = `${page}/${id}`;
            assert.equal(resolveAppRoute(own), `${page}/[chargeId]`);
            for (const method of ["GET", "HEAD"]) {
              const response = askOldMail(own, method, host);
              assert.equal(response.headers.get("x-middleware-next"), "1", own);
              assert.equal(response.headers.get("location"), null);
            }
            for (const path of [
              `${own}/`,
              `${own}?utm_source=test&token=synthetic`,
              `${own}?_rsc=1`,
              `${page.toUpperCase()}/${id}`,
            ]) {
              assert.equal(firstMatch(redirects, path), undefined, path);
              for (const method of ["GET", "HEAD"]) {
                const response = askOldMail(path, method, host);
                assert.equal(response.status, 307, path);
                assert.equal(response.headers.get("location"), `https://egghead.io${own}`);
                assert.equal(response.headers.get("cache-control"), "no-store");
                assert.equal(response.headers.get("referrer-policy"), "no-referrer");
                assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
                assert.equal(response.body, null);
              }
            }
            const before = await unstable_getResponseFromNextConfig({
              url: `https://${host}${own}`,
              headers: { host },
              nextConfig,
            });
            assert.equal(before.headers.get("location"), null, "a Next redirect runs first");
            // Whatever the page then says: not kept, not indexed, not passed on.
            assert.equal(before.headers.get("cache-control"), "private, no-store");
            assert.equal(before.headers.get("x-robots-tag"), "noindex, nofollow");
            assert.equal(before.headers.get("referrer-policy"), "strict-origin");
          }),
        ),
      ),
    );
  });

  void test("stay on the site they were opened on", () => {
    const before = process.env["NEXT_PUBLIC_APP_URL"];
    process.env["NEXT_PUBLIC_APP_URL"] = "https://preview.example.invalid";
    try {
      const response = askOldMail("/Workshop/invoice/ch_1AbC/?utm_source=test");
      assert.equal(response.status, 307);
      assert.equal(
        response.headers.get("location"),
        "https://preview.example.invalid/workshop/invoice/ch_1AbC",
      );
    } finally {
      if (before === undefined) delete process.env["NEXT_PUBLIC_APP_URL"];
      else process.env["NEXT_PUBLIC_APP_URL"] = before;
    }
  });

  void test("let Next's own request for the page through", () => {
    for (const [query, status] of [
      ["_rsc=1", 200],
      ["_rsc=1&token=synthetic", 307],
    ] as const) {
      const response = proxy(
        new NextRequest(`https://egghead.io/workshop/invoice/ch_1AbC?${query}`, {
          headers: { host: "egghead.io", rsc: "1" },
        }),
      );
      assert.equal(response.status, status, query);
    }
  });

  void test("go to /invoices with any other form of ID", () => {
    const ids = [
      "abc123",
      "ch_",
      "CH_1AbC",
      "cs_1AbC",
      "xch_1AbC",
      "ch_1-AbC",
      "ch%5F1AbC",
      "ch_1AbC%2Fx",
      "ch_1AbC%0A",
      "ch_1AbC%3Fx",
    ];
    for (const page of INVOICES) {
      for (const id of ids) {
        const response = askOldMail(`${page}/${id}`);
        assert.equal(response.status, 307, id);
        assert.equal(response.headers.get("location"), "https://egghead.io/invoices", id);
      }
    }
    // Memberships had their own invoice pages. They aren't here.
    assert.equal(
      askOldMail("/invoices/ch_1AbC").headers.get("location"),
      "https://egghead.io/invoices",
    );
  });

  void test("answer reads only, and leave other paths and app.egghead.io alone", () => {
    for (const page of INVOICES) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const response = askOldMail(`${page}/ch_1AbC`, method);
        assert.equal(response.status, 405, method);
        assert.equal(response.headers.get("allow"), "GET, HEAD");
        assert.equal(response.headers.get("location"), null);
      }
      for (const path of [`${page}/ch_1AbC/x`, `${page}/ch_1AbC/ch_1AbC`, `/x${page}/ch_1AbC`])
        assert.equal(askOldMail(path).headers.get("x-middleware-next"), "1", path);
      const old = askOldMail(`${page}/ch_1AbC`, "GET", "app.egghead.io");
      assert.equal(old.status, 404, page);
      assert.equal(old.headers.get("location"), null);
    }
    assert.equal(
      askOldMail("/workshop/other/invoice/ch_1AbC").headers.get("x-middleware-next"),
      "1",
    );
  });
});

void test("mail pages stay on the old site until opted in, then serve private pages here", () => {
  const before = process.env["EGGHEAD_MARKETING_PAGES"];
  const runtime = process.env["EGGHEAD_RUNTIME"];
  try {
    const query = "?from=one&from=two&&x=%2f+";
    for (const page of OLD_MAIL_PAGES) {
      delete process.env["EGGHEAD_MARKETING_PAGES"];
      assert.equal(
        askOldMail(page + query).headers.get("location"),
        "https://beta.egghead.io" + page + query,
      );
      process.env["EGGHEAD_MARKETING_PAGES"] = "true";
      process.env["EGGHEAD_RUNTIME"] = "beta";
      assert.equal(
        askOldMail(page + query).headers.get("location"),
        "https://beta.egghead.io" + page + query,
      );
      process.env["EGGHEAD_RUNTIME"] = "local";
      for (const method of ["GET", "HEAD"]) {
        const answer = askOldMail(page + query, method);
        assert.equal(answer.headers.get("x-middleware-next"), "1");
        assert.equal(answer.headers.get("referrer-policy"), "strict-origin");
        assert.equal(answer.headers.get("cache-control"), "no-store");
        assert.equal(answer.headers.get("x-robots-tag"), "noindex, nofollow");
        assert.equal(
          askOldMail(page.toUpperCase() + "/" + query, method).headers.get("location"),
          "https://egghead.io" + page + query,
        );
      }
      assert.equal(askOldMail(page, "POST").status, 405);
    }
  } finally {
    if (before === undefined) delete process.env["EGGHEAD_MARKETING_PAGES"];
    else process.env["EGGHEAD_MARKETING_PAGES"] = before;
    if (runtime === undefined) delete process.env["EGGHEAD_RUNTIME"];
    else process.env["EGGHEAD_RUNTIME"] = runtime;
  }
});

void test("old unsubscribe links on app.egghead.io lead to our page once it's open", () => {
  const names = ["EGGHEAD_MARKETING_PAGES", "EGGHEAD_RUNTIME"] as const;
  const before = names.map((name) => [name, process.env[name]] as const);
  const page = "https://egghead.io/unsubscribed";
  const contact = "https://egghead.io/contact";
  const links = [
    ["/unsubscribed", page],
    ["/unsubscribed/", page],
    ["/unsubscribed?cio_id=0a1b2c3d4e5f", `${page}?cio_id=0a1b2c3d4e5f`],
    // The topic decides whether the page asks first.
    [
      "/unsubscribed?from=onboarding&utm_source=x&cio_id=0a1b",
      `${page}?cio_id=0a1b&from=onboarding`,
    ],
    // Two contacts stay two, so the page can refuse them.
    ["/unsubscribed?cio_id=a&cio_id=b", `${page}?cio_id=a&cio_id=b`],
    ["/unsubscribed?cio_id=co_0a1b-2c&email=me%40example.test", `${page}?cio_id=co_0a1b-2c`],
    // One value that isn't plain takes the whole query with it.
    ["/unsubscribed?cio_id=me%40example.test", page],
    ["/unsubscribed?cio_id=0a1b&from=me%40example.test", page],
    ["/unsubscribed?cio_id=0a1b&cio_id=me%40example.test&from=onboarding", page],
    ["/unsubscribed?cio_id=a%26from%3Db%23c", page],
    ["/unsubscribed?cio_id=0a1b%0A", page],
    ["/unsubscribed?cio_id=0a1b&cio_id=", page],
    ["/mailkick/subscriptions/TOKEN/unsubscribe?cio_id=0a1b", page],
  ] as const;
  const ask = (path: string, method = "GET") => askOldMail(path, method, legacyHost);
  const leadsTo = (path: string, target: string) => {
    for (const method of ["GET", "HEAD"]) {
      const answer = ask(path, method);
      assert.equal(answer.status, 307, path);
      assert.equal(answer.headers.get("location"), target, path);
      assert.equal(answer.headers.get("cache-control"), "no-store");
      assert.equal(answer.headers.get("referrer-policy"), "no-referrer");
    }
  };
  try {
    process.env["EGGHEAD_RUNTIME"] = "local";
    process.env["EGGHEAD_MARKETING_PAGES"] = "true";
    for (const [path, target] of links) leadsTo(path, target);
    leadsTo("/confirm/TOKEN", contact);
    assert.equal(ask("/unsubscribed?cio_id=0a1b", "POST").status, 405);
    assert.equal(ask("/unsubscribed/other").status, 404);

    // Beta has no page, so its answer stays the contact page.
    process.env["EGGHEAD_RUNTIME"] = "beta";
    for (const [path] of links) leadsTo(path, contact);
    process.env["EGGHEAD_RUNTIME"] = "local";
    delete process.env["EGGHEAD_MARKETING_PAGES"];
    for (const [path] of links) leadsTo(path, contact);
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
