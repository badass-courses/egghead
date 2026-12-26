import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { checkInstalledPatches } from "./check-installed-patches";

const HEAD = "diff --git a/dist/time.js b/dist/time.js\n--- a/dist/time.js\n+++ b/dist/time.js\n";
const ORIGINAL = "start\nif (!seconds) {\nend\n";
const PATCHED = "start\n// zero is a time\nif (seconds === null) {\nend\n";
const PATCH = `${HEAD}@@ -1,3 +1,4 @@
 start
-if (!seconds) {
+// zero is a time
+if (seconds === null) {
 end
`;
const FILE = "patches/@scope__time@1.0.0.patch";
const LISTED = `packages:\n  - "apps/*"\npatchedDependencies:\n  # Why we need it.\n  "@scope/time@1.0.0": ${FILE}\n`;
const APP = "apps/web/node_modules/@scope/time";

const home = (copy: string) => `node_modules/.pnpm/${copy}/node_modules/@scope/time`;
type Install = {
  /** Folders in `.pnpm`, and what their `dist/time.js` holds. */
  copies?: Record<string, string>;
  /** Links to those folders. */
  links?: Record<string, string>;
  config?: string;
  patches?: Record<string, string>;
};
/** A pnpm-shaped install in a folder of its own, reached through a link, as
 * temporary folders are on a Mac. */
function installed<Result>(input: Install, use: (root: string) => Result): Result {
  const { copies = { one: PATCHED }, links = { [APP]: "one" }, config = LISTED } = input;
  const root = mkdtempSync(path.join(tmpdir(), "installed-patches-"));
  const link = `${root}-link`;
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  try {
    write("pnpm-workspace.yaml", config);
    for (const [file, text] of Object.entries(input.patches ?? { [FILE]: PATCH }))
      write(file, text);
    for (const [copy, text] of Object.entries(copies)) {
      write(`${home(copy)}/package.json`, '{"name":"@scope/time","version":"1.0.0"}');
      write(`${home(copy)}/dist/time.js`, text);
    }
    for (const [from, copy] of Object.entries(links)) {
      mkdirSync(path.dirname(path.join(root, from)), { recursive: true });
      symlinkSync(path.join(root, home(copy)), path.join(root, from));
    }
    symlinkSync(root, link);
    return use(link);
  } finally {
    rmSync(link, { force: true });
    rmSync(root, { recursive: true });
  }
}
const check = (input: Install) => installed(input, checkInstalledPatches);
const refuses = (input: Install, why: RegExp) => assert.throws(() => check(input), why);
const PASSED = { errors: [], passed: ["@scope/time@1.0.0 (1 copy)"], unpatched: [] };

void test("a patched install passes, whatever its line endings", () => {
  for (const text of [PATCHED, PATCHED.replaceAll("\n", "\r\n")])
    assert.deepEqual(check({ copies: { one: text } }), PASSED);
});

void test("an unpatched copy fails and is named", () => {
  assert.deepEqual(check({ copies: { one: ORIGINAL } }).unpatched, [
    "@scope/time@1.0.0 is installed without its patch in node_modules/.pnpm/one/node_modules/@scope/time: dist/time.js",
  ]);
});

void test("one unpatched copy fails even when another is patched", () => {
  const { unpatched } = check({
    copies: { one: PATCHED, two: ORIGINAL },
    links: { [APP]: "one", "packages/core/node_modules/@scope/time": "two" },
  });
  assert.equal(unpatched.length, 1);
  assert.match(unpatched[0] ?? "", /\.pnpm\/two\//);
});

void test("a copy only another package depends on is checked too", () => {
  const { unpatched } = check({
    copies: { one: PATCHED, two: ORIGINAL },
    links: { [APP]: "one", "node_modules/.pnpm/one/node_modules/other-time": "two" },
  });
  assert.equal(unpatched.length, 1);
});

void test("an old copy that nothing links to is ignored", () => {
  assert.deepEqual(check({ copies: { one: PATCHED, old: ORIGINAL } }), PASSED);
});

void test("every hunk in a file has to be there", () => {
  const patches = { [FILE]: `${PATCH}@@ -8,2 +9,2 @@\n late\n-old end\n+new end\n` };
  assert.deepEqual(
    check({ patches, copies: { one: `${PATCHED}middle\nlate\nnew end\n` } }),
    PASSED,
  );
  for (const text of [`${PATCHED}late\nold end\n`, `${ORIGINAL}late\nnew end\n`])
    assert.equal(check({ patches, copies: { one: text } }).unpatched.length, 1);
});

void test("only whole lines count", () => {
  const { unpatched } = check({ copies: { one: PATCHED.replace("end", "ending") } });
  assert.equal(unpatched.length, 1);
});

void test("a patch is found where pnpm's list says it is", () => {
  const config = LISTED.replace(FILE, "fixes/time.patch");
  const patches = { "fixes/time.patch": PATCH };
  assert.deepEqual(check({ config, patches }), PASSED);
  assert.equal(check({ config, patches, copies: { one: ORIGINAL } }).unpatched.length, 1);
});

void test("a patch file pnpm was never told about gets its own message", () => {
  assert.deepEqual(check({ config: 'packages:\n  - "apps/*"\n' }), {
    errors: [
      "patches/@scope__time@1.0.0.patch isn't listed under patchedDependencies, so pnpm never applies it. List it or delete it.",
    ],
    passed: [],
    unpatched: [],
  });
});

void test("a patch for a package that isn't installed fails", () => {
  assert.deepEqual(check({ copies: {}, links: {} }).errors, [
    "@scope/time@1.0.0 has a patch but isn't installed.",
  ]);
});

void test("a patch it can't judge is refused", () => {
  const patch = (text: string) => ({ patches: { [FILE]: text } });
  // The original already reads "start, middle", so this could never fail.
  refuses(patch(`${HEAD}@@ -1,3 +1,2 @@\n start\n middle\n-end\n`), /only removes lines/);
  // Without context lines nothing is left to look for.
  refuses(patch(`${HEAD}@@ -3 +2,0 @@\n-end\n`), /only removes lines/);
  const twice = "@@ -1 +1 @@\n-old\n+new\n@@ -9 +9 @@\n-older\n+new\n";
  refuses(patch(`${HEAD}${twice}`), /two hunks in one file/);
  // The short one is a part of the long one, whichever comes first.
  const short = "@@ -1 +1 @@\n-old\n+new\n";
  const long = "@@ -9 +9,2 @@\n-older\n+new\n+more\n";
  refuses(patch(`${HEAD}${short}${long}`), /two hunks in one file/);
  refuses(patch(`${HEAD}${long}${short}`), /two hunks in one file/);
  refuses(patch("--- a/old.js\n+++ /dev/null\n"), /removes a file/);
  refuses(patch("just a note\n"), /has nothing to check/);
  refuses({ config: LISTED.replace("time@1.0.0", "time") }, /without one exact version/);
  refuses({ config: "patchedDependencies: { a: b }\n" }, /Can't read this line/);
});

void test("the script's exit code stops a build", () => {
  const script = fileURLToPath(new URL("./check-installed-patches.ts", import.meta.url));
  const run = (input: Install) =>
    installed(input, (root) =>
      spawnSync(process.execPath, ["--import", "tsx", script, root], { encoding: "utf8" }),
    );
  const good = run({});
  assert.equal(good.status, 0);
  assert.equal(good.stdout, "Patch check passed: @scope/time@1.0.0 (1 copy)\n");
  const bad = run({ copies: { one: ORIGINAL } });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /without its patch[^]*without the build cache/);
  const unlisted = run({ config: "packages: []\n" });
  assert.equal(unlisted.status, 1);
  assert.doesNotMatch(unlisted.stderr, /build cache/);
});

void test("both apps check their patches before they build", () => {
  for (const app of ["web", "builder-egghead"]) {
    const { scripts } = z
      .object({ scripts: z.object({ build: z.string() }) })
      .parse(
        JSON.parse(readFileSync(new URL(`../apps/${app}/package.json`, import.meta.url), "utf8")),
      );
    assert.match(
      scripts.build,
      /^tsx \.\.\/\.\.\/scripts\/check-installed-patches\.ts && next build/,
    );
  }
});

void test("this repo's own install has every patch", () => {
  const { errors, unpatched } = checkInstalledPatches(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  );
  assert.deepEqual([...errors, ...unpatched], []);
});
