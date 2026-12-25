// Old egghead addresses of the Epic React and Testing JavaScript courses, and of
// two lessons, go to each course's own home page.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";

import nextConfig from "../../next.config";
import { config, proxy } from "../../src/proxy";
import { contentGapDestination, courseHomeDestination } from "../../src/routing/legacy-redirects";
import { firstMatch, redirects } from "./route-table";

const EPIC_REACT = "https://www.epicreact.dev/";
const TESTING_JAVASCRIPT = "https://www.testingjavascript.com/";

const OLD_COURSES = [
  ["build-an-epic-react-app-ceee", EPIC_REACT],
  ["epic-react-01-react-fundamentals-e43e", EPIC_REACT],
  ["epic-react-02-react-hooks-2ab1", EPIC_REACT],
  ["epic-react-03-advanced-react-hooks-5c14", EPIC_REACT],
  ["epic-react-04-advanced-react-patterns-36ac", EPIC_REACT],
  ["epic-react-05-react-performance-8eec", EPIC_REACT],
  ["epic-react-06-testing-react-apps-90e6", EPIC_REACT],
  ["epic-react-07-react-suspense-c0da", EPIC_REACT],
  ["epic-react-basic-5c01", EPIC_REACT],
  ["epic-react-expert-interviews-c3b3", EPIC_REACT],
  ["epic-react-pro-e28f", EPIC_REACT],
  ["epic-react-standard-1a45", EPIC_REACT],
  ["basic-testing", TESTING_JAVASCRIPT],
  ["configure-jest-for-testing-javascript-applications-5fc9", TESTING_JAVASCRIPT],
  ["full-testing", TESTING_JAVASCRIPT],
  ["fundamentals-of-testing-in-javascript-2c8a", TESTING_JAVASCRIPT],
  ["install-configure-and-script-cypress-for-javascript-web-applications-fca9", TESTING_JAVASCRIPT],
  ["javascript-mocking-fundamentals-8442", TESTING_JAVASCRIPT],
  ["pro-testing", TESTING_JAVASCRIPT],
  ["standard-testing", TESTING_JAVASCRIPT],
  ["static-analysis-testing-javascript-applications-6c9c", TESTING_JAVASCRIPT],
  ["test-node-js-backends-1f90", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library-72cf", TESTING_JAVASCRIPT],
  ["testing-javascript-interviews-bonus-de29", TESTING_JAVASCRIPT],
  ["use-dom-testing-library-to-test-any-js-framework-ae28", TESTING_JAVASCRIPT],
  ["v1-configure-jest-for-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["v1-install-configure-and-script-cypress-for-javascript-web-applications", TESTING_JAVASCRIPT],
  ["v1-static-analysis-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["v1-test-react-components-with-jest-and-react-testing-library", TESTING_JAVASCRIPT],
  ["configure-jest-for-real-world-applications", TESTING_JAVASCRIPT],
  ["configure-jest-for-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["configure-jest-for-testing-javascript-applications-b3674a", TESTING_JAVASCRIPT],
  ["configure-jest-for-testing-javascript-applications-b76e2d", TESTING_JAVASCRIPT],
  ["fundamentals-of-testing-in-javascript", TESTING_JAVASCRIPT],
  ["install-configure-and-script-cypress-for-javascript-web-applications", TESTING_JAVASCRIPT],
  ["install-configure-and-script-cypress-for-javascript-web-applications-8184", TESTING_JAVASCRIPT],
  [
    "install-configure-and-script-cypress-for-javascript-web-applications-8e3c7b",
    TESTING_JAVASCRIPT,
  ],
  [
    "install-configure-and-script-cypress-for-javascript-web-applications-b5ee43",
    TESTING_JAVASCRIPT,
  ],
  ["javascript-mocking-fundamentals", TESTING_JAVASCRIPT],
  ["standard-testing-3e1907d4", TESTING_JAVASCRIPT],
  ["static-analysis-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["static-analysis-testing-javascript-applications-71c1", TESTING_JAVASCRIPT],
  ["static-analysis-testing-javascript-applications-cb1920", TESTING_JAVASCRIPT],
  ["static-analysis-testing-javascript-applications-e4fe7e", TESTING_JAVASCRIPT],
  ["test-node-js-backends", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library-0bbe87", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library-25e979", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library-30af", TESTING_JAVASCRIPT],
  ["test-react-components-with-jest-and-react-testing-library-82bd", TESTING_JAVASCRIPT],
  ["testing-javascript-interviews-bonus", TESTING_JAVASCRIPT],
  ["use-dom-testing-library-to-test-any-js-framework", TESTING_JAVASCRIPT],
  [
    "use-jest-dom-testing-library-jest-dom-and-react-testing-library-to-test-react",
    TESTING_JAVASCRIPT,
  ],
  ["v1-configure-jest-for-testing-javascript-applications-9c8addb8", TESTING_JAVASCRIPT],
  ["v1-fundamentals-of-testing-in-javascript", TESTING_JAVASCRIPT],
  [
    "v1-install-configure-and-script-cypress-for-javascript-web-applications-6c6df47b",
    TESTING_JAVASCRIPT,
  ],
  ["v1-static-analysis-testing-javascript-applications-e8e003c0", TESTING_JAVASCRIPT],
  ["v1-test-react-components-with-jest-and-react-testing-library-c4190642", TESTING_JAVASCRIPT],
  ["v2-configure-jest-for-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["v2-install-configure-and-script-cypress-for-javascript-web-applications", TESTING_JAVASCRIPT],
  ["v2-static-analysis-testing-javascript-applications", TESTING_JAVASCRIPT],
  ["v2-test-react-components-with-jest-and-react-testing-library", TESTING_JAVASCRIPT],
] as const;

const OLD_LESSONS = ["egghead-er-02-00-01-react-hooks-welcome", "egghead-er-03-04-01-intro"];

// None of this may reach the other site.
const QUERY = "?cio_id=synthetic&utm_source=synthetic";

function visit(path: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  return proxy(new NextRequest(`https://egghead.io${path}`, init));
}

/** Follows our own redirects, as a browser would, until one leaves the site. */
function follow(path: string, hops = 0): { to: string; hops: number } {
  assert.ok(hops < 5, `too many redirects for ${path}`);
  const rule = firstMatch(redirects, path);
  if (rule) return follow(rule.destination, hops + 1);
  const location = visit(path).headers.get("location");
  return location ? { to: location, hops: hops + 1 } : { to: path, hops };
}

void describe("old Epic React and Testing JavaScript course addresses", () => {
  for (const [slug, home] of OLD_COURSES) {
    void test(slug, () => {
      const path = `/courses/${slug}`;
      assert.equal(
        unstable_doesMiddlewareMatch({ config, nextConfig, url: `https://egghead.io${path}` }),
        true,
      );
      for (const method of ["GET", "HEAD"]) {
        const response = visit(path, { method });
        assert.equal(response.status, 308);
        assert.equal(response.headers.get("location"), home);
      }
      assert.deepEqual(follow(path), { to: home, hops: 1 });
      for (const other of [`${path}/`, `/playlists/${slug}`, `/collections/${slug}`]) {
        assert.deepEqual(follow(other), { to: home, hops: 2 }, other);
      }
      for (const form of ["courses", "playlists", "collections"]) {
        assert.equal(follow(`/${form}/${slug}${QUERY}`).to, home, `${form} forwards the query`);
      }
      assert.equal(contentGapDestination(path), undefined, "it has two destinations");
    });
  }

  for (const slug of OLD_LESSONS) {
    void test(slug, () => {
      const path = `/lessons/${slug}`;
      assert.equal(visit(path).status, 308);
      assert.deepEqual(follow(path), { to: EPIC_REACT, hops: 1 });
      assert.deepEqual(follow(`${path}/`), { to: EPIC_REACT, hops: 2 });
      assert.equal(follow(path + QUERY).to, EPIC_REACT, "it forwards the query");
      assert.equal(contentGapDestination(path), undefined, "it has two destinations");
    });
  }

  void test("the course's site isn't told which page sent the visitor", () => {
    const response = visit(`/courses/epic-react-pro-e28f${QUERY}`);
    assert.equal(response.headers.get("location"), EPIC_REACT);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  void test("courses with their own page here, and similar names, are left alone", () => {
    for (const path of [
      "/courses/welcome-to-epic-react-1044",
      "/welcome-to-epic-react-1044",
      "/courses/testing-javascript-workshop-overview-fd24",
      "/testing-javascript-workshop-overview-fd24",
      "/courses/test-production-ready-apps-with-cypress",
      "/courses/end-to-end-testing-with-cypress",
      "/courses/full-testing-synthetic",
      "/courses/synthetic-full-testing",
      "/courses/full-testing/course_feed",
      "/courses/constructor",
      "/courses",
      "/lessons/full-testing",
      "/lessons/egghead-er-00-00-00-welcome-to-epic-react",
      "/courses/egghead-er-03-04-01-intro",
      "/q/full-testing",
    ]) {
      assert.equal(courseHomeDestination(path), undefined, path);
      assert.deepEqual(follow(path), { to: path, hops: 0 }, path);
    }
    assert.equal(
      courseHomeDestination("/courses/testing-javascript-with-jest-a36c4074"),
      undefined,
    );
  });

  void test("writes and server actions are not redirected", () => {
    for (const init of [{ method: "POST" }, { headers: { "next-action": "synthetic" } }]) {
      assert.equal(visit("/courses/full-testing", init).headers.get("x-middleware-next"), "1");
    }
  });
});
