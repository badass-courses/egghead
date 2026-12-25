import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkInstalledPatches, patchedFiles } from "./check-installed-patches";

const ORIGINAL = "start\nif (!seconds) {\nend\n";
const PATCHED = "start\n// zero is a time\nif (seconds === null) {\nend\n";
const PATCH = `diff --git a/dist/time.js b/dist/time.js
index 1111111..2222222 100644
--- a/dist/time.js
+++ b/dist/time.js
@@ -1,3 +1,4 @@
 start
-if (!seconds) {
+// zero is a time
+if (seconds === null) {
 end
`;

const home = (copy: string) => `node_modules/.pnpm/${copy}/node_modules/@scope/time`;
/** A pnpm-shaped install: `copies` are folders in `.pnpm`, `links` point at them. */
function install(copies: Record<string, string>, links: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), "installed-patches-"));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write("patches/@scope__time@1.0.0.patch", PATCH);
  for (const [copy, text] of Object.entries(copies)) {
    write(`${home(copy)}/package.json`, '{"name":"@scope/time","version":"1.0.0"}');
    write(`${home(copy)}/dist/time.js`, text);
  }
  for (const [link, copy] of Object.entries(links)) {
    mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
    symlinkSync(path.join(root, home(copy)), path.join(root, link));
  }
  return root;
}
function check(copies: Record<string, string>, links: Record<string, string>) {
  const root = install(copies, links);
  try {
    return checkInstalledPatches(root);
  } finally {
    rmSync(root, { recursive: true });
  }
}
const APP = "apps/web/node_modules/@scope/time";

void test("a patched install passes, whatever its line endings", () => {
  for (const text of [PATCHED, PATCHED.replaceAll("\n", "\r\n")])
    assert.deepEqual(check({ one: text }, { [APP]: "one" }), {
      errors: [],
      passed: ["@scope/time@1.0.0 (1 copy)"],
    });
});

void test("an unpatched copy fails and is named", () => {
  assert.deepEqual(check({ one: ORIGINAL }, { [APP]: "one" }).errors, [
    "@scope/time@1.0.0 is installed without its patch in node_modules/.pnpm/one/node_modules/@scope/time: dist/time.js",
  ]);
});

void test("one unpatched copy fails even when another is patched", () => {
  const { errors } = check(
    { one: PATCHED, two: ORIGINAL },
    { [APP]: "one", "packages/core/node_modules/@scope/time": "two" },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /\.pnpm\/two\//);
});

void test("a copy only another package depends on is checked too", () => {
  const { errors } = check(
    { one: PATCHED, two: ORIGINAL },
    { [APP]: "one", "node_modules/.pnpm/one/node_modules/other-time": "two" },
  );
  assert.equal(errors.length, 1);
});

void test("an old copy that nothing links to is ignored", () => {
  assert.deepEqual(check({ one: PATCHED, old: ORIGINAL }, { [APP]: "one" }).errors, []);
});

void test("a patch for a package that isn't installed fails", () => {
  assert.deepEqual(check({}, {}).errors, ["@scope/time@1.0.0 has a patch but isn't installed."]);
});

void test("a patch with nothing to check is refused", () => {
  assert.deepEqual(patchedFiles("just a note\n"), []);
  assert.throws(() => patchedFiles("--- a/old.js\n+++ /dev/null\n"), /removes a file/);
});

void test("this repo's own install has every patch", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  assert.deepEqual(checkInstalledPatches(root).errors, []);
});
