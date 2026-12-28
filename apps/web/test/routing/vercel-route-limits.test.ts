// Keeps the route config that Vercel receives under its limits. The real sizes
// depend on production content, so scripts/check-vercel-routes.ts measures them
// at the end of each Vercel build. This covers that check and the setting that
// keeps the routes short.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "next/dist/server/config-shared";
import { z } from "zod";
import nextConfig from "../../next.config";
import {
  checkVercelRoutes,
  ROUTE_COUNT,
  ROUTE_VALUE_LENGTH,
} from "../../scripts/check-vercel-routes";

const withValue = (length: number) => ({
  routes: [{ src: "/a", has: [{ type: "header", key: "k", value: "x".repeat(length) }] }],
});
const withCount = (length: number) => ({
  routes: Array.from({ length }, () => ({ src: "/a" })),
});

const webDir = fileURLToPath(new URL("../../", import.meta.url));
const tsx = import.meta.resolve("tsx");

/** Runs the check as the build does: no arguments, from a folder that holds the
 * build output. `config` is what Next wrote there, if anything. */
function runCheck({
  config,
  env = {},
  symlinked = false,
}: {
  config?: unknown;
  env?: Record<string, string>;
  symlinked?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "vercel-routes-"));
  try {
    if (config !== undefined) {
      mkdirSync(join(dir, ".next/output"), { recursive: true });
      writeFileSync(join(dir, ".next/output/config.json"), JSON.stringify(config));
    }
    if (symlinked) symlinkSync(webDir, join(dir, "web"));
    const script = join(symlinked ? join(dir, "web") : webDir, "scripts/check-vercel-routes.ts");
    const {
      NEXT_ADAPTER_PATH: _adapter,
      TSX_TSCONFIG_PATH: _tsconfig,
      VERCEL: _vercel,
      ...rest
    } = process.env;
    return spawnSync(process.execPath, ["--import", tsx, script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...rest, ...env },
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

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
    assert.ok(scripts.build.endsWith("&& next build && tsx scripts/check-vercel-routes.ts"));
  });

  void test("a joined course pattern fails and is named with its length", () => {
    const courses = Array.from({ length: 120 }, (_, n) => `made-up-course-with-a-long-name-${n}`);
    const src = `^[/]?/(${courses.join("|")})/(?<nxtPentry>[^/]+?)(?:/)?$`;
    const { errors, longest, warnings } = checkVercelRoutes({
      routes: [{ handle: "rewrite" }, { src, dest: "/$1/[entry]?nxtPentry=$nxtPentry" }],
    });
    assert.ok(src.length > 4096);
    assert.equal(longest, src.length);
    assert.deepEqual(warnings, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /^Route 1 to \/\$1\/\[entry\]/);
    assert.ok(errors[0]?.includes(`"src" is ${src.length} characters`));
  });

  void test("a long value warns past 3,500 characters and fails only past 4,096", () => {
    assert.deepEqual(ROUTE_VALUE_LENGTH, { max: 4_096, warn: 3_500 });
    const at = checkVercelRoutes(withValue(3_500));
    assert.deepEqual([at.errors, at.warnings], [[], []]);
    for (const length of [3_501, 4_096]) {
      const { errors, warnings } = checkVercelRoutes(withValue(length));
      assert.deepEqual(errors, []);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]?.includes(`"has.0.value" is ${length} characters`));
    }
    const over = checkVercelRoutes(withValue(4_097));
    assert.deepEqual(over.warnings, []);
    assert.equal(over.errors.length, 1);
    assert.ok(over.errors[0]?.includes('"has.0.value" is 4097 characters'));
  });

  void test("the route count warns past 1,900 and fails only past 2,048", () => {
    assert.deepEqual(ROUTE_COUNT, { max: 2_048, warn: 1_900 });
    const at = checkVercelRoutes(withCount(1_900));
    assert.deepEqual([at.errors, at.warnings], [[], []]);
    for (const length of [1_901, 2_048]) {
      const { errors, warnings } = checkVercelRoutes(withCount(length));
      assert.deepEqual(errors, []);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]?.startsWith(`The build has ${length} routes`));
    }
    const over = checkVercelRoutes(withCount(2_049));
    assert.deepEqual(over.warnings, []);
    assert.equal(over.errors.length, 1);
    assert.ok(over.errors[0]?.startsWith("The build has 2049 routes"));
  });

  void test("a warning lets the build through and an error stops it", () => {
    const near = runCheck({ config: withValue(4_096) });
    assert.equal(near.status, 0);
    assert.match(near.stderr, /^WARNING: Vercel route check.*\nRoute 0 to /);
    assert.match(near.stdout, /passed with a warning/);
    const over = runCheck({ config: withValue(4_097) });
    assert.equal(over.status, 1);
    assert.match(over.stderr, /^Vercel route check failed.*\nRoute 0 to /);
  });

  void test("a symlinked checkout still runs the check", () => {
    const over = runCheck({ config: withValue(4_097), symlinked: true });
    assert.equal(over.status, 1);
    assert.match(over.stderr, /^Vercel route check failed/);
  });

  void test("a local build writes no route config, so the check is skipped", () => {
    const local = runCheck({});
    assert.equal(local.status, 0);
    assert.equal(local.stderr, "");
    assert.match(local.stdout, /^Vercel route check skipped: .*\.next\/output\/config\.json/);
  });

  void test("a missing route config fails when Next built through Vercel's adapter", () => {
    const missing = runCheck({ env: { NEXT_ADAPTER_PATH: "/adapter/index.js", VERCEL: "1" } });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Vercel route check failed: .*\.next\/output\/config\.json/);
  });

  void test("a Vercel build without the adapter passes, and says nothing was checked", () => {
    const old = runCheck({ env: { VERCEL: "1" } });
    assert.equal(old.status, 0);
    assert.match(old.stderr, /^WARNING: Vercel route check did not run/);
  });
});
