// Keeps the route config that Vercel receives under its limits. The real sizes
// depend on production content, so scripts/check-vercel-routes.ts measures them
// at the end of each Vercel build. This covers that check and the setting that
// keeps the routes short.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { defaultConfig } from "next/dist/server/config-shared";
import { z } from "zod";
import nextConfig from "../../next.config";
import {
  checkVercelRoutes,
  MAX_ROUTE_COUNT,
  MAX_ROUTE_VALUE_LENGTH,
} from "../../scripts/check-vercel-routes";

const has = (value: string) => ({ src: "/a", has: [{ type: "header", key: "k", value }] });

void describe("Vercel route limits", () => {
  void test("Next keeps one set of routes per course instead of joining them all", () => {
    assert.equal(nextConfig.experimental?.collapseAdapterRoutes, false);
    assert.ok(
      "collapseAdapterRoutes" in defaultConfig.experimental,
      "This Next release no longer has collapseAdapterRoutes. Without it, every course with a prebuilt lesson is joined into one route pattern, and Vercel refuses that past 4096 characters. Confirm Next now caps the pattern before upgrading.",
    );
  });

  void test("the web build runs the route check after next build", () => {
    const { scripts } = z
      .object({ scripts: z.object({ build: z.string() }) })
      .parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")));
    assert.equal(scripts.build, "next build && tsx scripts/check-vercel-routes.ts");
  });

  void test("a joined course pattern fails and is named with its length", () => {
    const courses = Array.from({ length: 120 }, (_, n) => `made-up-course-with-a-long-name-${n}`);
    const src = `^[/]?/(${courses.join("|")})/(?<nxtPentry>[^/]+?)(?:/)?$`;
    const { longest, problems } = checkVercelRoutes({
      routes: [{ handle: "rewrite" }, { src, dest: "/$1/[entry]?nxtPentry=$nxtPentry" }],
    });
    assert.ok(src.length > 4096);
    assert.equal(longest, src.length);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /^Route 1 to \/\$1\/\[entry\]/);
    assert.ok(problems[0]?.includes(`"src" is ${src.length} characters`));
  });

  void test("nested values and the route count are checked, and the limits themselves pass", () => {
    const at = "x".repeat(MAX_ROUTE_VALUE_LENGTH);
    const full = Array.from({ length: MAX_ROUTE_COUNT }, () => ({ src: "/a" }));
    assert.deepEqual(checkVercelRoutes({ routes: [has(at)] }).problems, []);
    assert.deepEqual(checkVercelRoutes({ routes: full }).problems, []);
    const long = checkVercelRoutes({ routes: [has(`${at}x`)] });
    assert.match(long.problems[0] ?? "", /"has\.0\.value" is 3501 characters/);
    const many = checkVercelRoutes({ routes: [...full, { src: "/a" }] });
    assert.match(many.problems[0] ?? "", /^The build has 1901 routes/);
  });
});
