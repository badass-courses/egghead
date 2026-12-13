import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { guardValueCalled, verifySentinelGuard, SENTINEL_GUARD_FILES } from "./erasure-cb-guard";
import { createGuardFixture } from "./fixtures/erasure-cb/guard-repo";
import { sequence } from "./erasure-cb-sequence";

async function realSentinelGuardFixture(handler?: string) {
  const repo = await createGuardFixture();
  const files = [
    SENTINEL_GUARD_FILES.module,
    "packages/core/src/erasure-sentinel.ts",
    ...SENTINEL_GUARD_FILES.consumers,
  ];
  await sequence(files, async (file) => {
    const content =
      file === "apps/web/src/subscriptions/grants/handler.ts" && handler !== undefined
        ? handler
        : await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    await mkdir(path.dirname(path.join(repo.dir, file)), { recursive: true });
    await writeFile(path.join(repo.dir, file), content);
  });
  const git = async (args: string[]) =>
    (await promisify(execFile)("git", args, { cwd: repo.dir })).stdout.trim();
  await git(["add", "--", ...files]);
  await git([
    "-c",
    "user.name=shitratgit[bot]",
    "-c",
    "user.email=286405550+shitratgit[bot]@users.noreply.github.com",
    "commit",
    "-m",
    "test real sentinel consumers",
  ]);
  return { dir: repo.dir, sha: await git(["rev-parse", "HEAD"]) };
}
const realWeb = () =>
  readFile(new URL("../apps/web/src/subscriptions/erasure-sentinel.ts", import.meta.url), "utf8");
const realCore = () =>
  readFile(new URL("../packages/core/src/erasure-sentinel.ts", import.meta.url), "utf8");

void test("sentinel core exports recognize the real handler and preserve the other four consumers", async () => {
  const repo = await realSentinelGuardFixture();
  const web = await realWeb();
  const core = await realCore();
  const pkg = z
    .object({ exports: z.object({ "./erasure-sentinel": z.literal("./src/erasure-sentinel.ts") }) })
    .parse(
      JSON.parse(await readFile(new URL("../packages/core/package.json", import.meta.url), "utf8")),
    );
  assert.equal(pkg.exports["./erasure-sentinel"], "./src/erasure-sentinel.ts");
  // Verify the already-recognized consumers first; the handler is the regression.
  await sequence(
    SENTINEL_GUARD_FILES.consumers.filter((file) => !file.endsWith("/handler.ts")),
    async (file) => {
      assert.equal(
        guardValueCalled(
          await readFile(new URL(`../${file}`, import.meta.url), "utf8"),
          web,
          core,
          file,
        ),
        true,
        file,
      );
    },
  );
  const handler = await readFile(
    new URL("../apps/web/src/subscriptions/grants/handler.ts", import.meta.url),
    "utf8",
  );
  assert.equal(
    guardValueCalled(handler, web, core, "apps/web/src/subscriptions/grants/handler.ts"),
    true,
    "actual grant handler core import and call",
  );
  assert.equal(await verifySentinelGuard(repo.sha, repo.dir), repo.sha);
});
void test("sentinel core export imported without a call still refuses", async () => {
  const repo = await realSentinelGuardFixture(
    "import { erasureSentinelSupportFault } from '@egghead/core/erasure-sentinel'; export const unused=true;",
  );
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_CALL_MISSING/);
});
void test("sentinel core consumer with no sentinel import still refuses", async () => {
  const repo = await realSentinelGuardFixture("export const noSentinel=true;");
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core export names from unrelated packages still refuse", async () => {
  await sequence(["erasureSentinelSupportFault", "isErasureSentinelUser"], async (name) => {
    const repo = await realSentinelGuardFixture(
      `import { ${name} } from '@unrelated/core/erasure-sentinel'; ${name}("synthetic");`,
    );
    await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
  });
});
void test("sentinel core aliases and type-only or wrong-module imports refuse", async () => {
  const web = await realWeb();
  const core = await realCore();
  const from = "'@egghead/core/erasure-sentinel'";
  assert.equal(
    guardValueCalled(
      `import {erasureSentinelSupportFault as park} from ${from}; park({customerId:null,key:undefined});`,
      web,
      core,
    ),
    false,
  );
  for (const content of [
    `import type {erasureSentinelSupportFault} from ${from}; erasureSentinelSupportFault();`,
    `import {type erasureSentinelSupportFault} from ${from}; erasureSentinelSupportFault();`,
    `export {erasureSentinelSupportFault} from ${from};`,
    `// import {erasureSentinelSupportFault} from ${from}; erasureSentinelSupportFault();`,
    "import {assertCheckoutNotErasureSentinel} from '@egghead/core/erasure-sentinel'; assertCheckoutNotErasureSentinel();",
  ])
    assert.equal(guardValueCalled(content, web, core), false, content);
});

async function changedGuardFixture(changes: Readonly<Record<string, string | null>>) {
  const repo = await createGuardFixture();
  const git = async (args: string[]) =>
    (await promisify(execFile)("git", args, { cwd: repo.dir })).stdout.trim();
  const commit = async (message: string) =>
    git([
      "-c",
      "user.name=shitratgit[bot]",
      "-c",
      "user.email=286405550+shitratgit[bot]@users.noreply.github.com",
      "commit",
      "-m",
      message,
    ]);
  // Track core first so removing it is a real missing-file revision on old and new fixtures.
  const corePath = "packages/core/src/erasure-sentinel.ts";
  await mkdir(path.dirname(path.join(repo.dir, corePath)), { recursive: true });
  await writeFile(path.join(repo.dir, corePath), await realCore());
  await git(["add", "--", corePath]);
  await commit("test tracked core module");
  await sequence(Object.entries(changes), async ([file, content]) => {
    const target = path.join(repo.dir, file);
    if (content === null) await rm(target);
    else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  });
  await git(["add", "--", ...Object.keys(changes)]);
  await commit("test sentinel module boundary");
  return { dir: repo.dir, sha: await git(["rev-parse", "HEAD"]) };
}
void test("sentinel core rejects a same-named export from another relative module", async () => {
  const repo = await changedGuardFixture({
    [SENTINEL_GUARD_FILES.module]: await realWeb(),
    "apps/web/src/subscriptions/other/erasure-sentinel.ts":
      "export function assertCheckoutNotErasureSentinel() { return false; }",
    "apps/web/src/subscriptions/checkout-customer.ts":
      "import { assertCheckoutNotErasureSentinel } from './other/erasure-sentinel'; assertCheckoutNotErasureSentinel();",
  });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core resolves valid relative imports against each consumer directory", async () => {
  const web = await realWeb();
  const core = await realCore();
  assert.equal(
    guardValueCalled(
      "import { assertCheckoutNotErasureSentinel } from './nested/../erasure-sentinel'; assertCheckoutNotErasureSentinel();",
      web,
      core,
      "apps/web/src/subscriptions/checkout-customer.ts",
    ),
    true,
  );
  assert.equal(
    guardValueCalled(
      "import { assertCheckoutNotErasureSentinel } from '../subscriptions/erasure-sentinel'; assertCheckoutNotErasureSentinel();",
      web,
      core,
      "apps/web/src/workshops/checkout.ts",
    ),
    true,
  );
});
void test("sentinel core cannot import the builtin when its pinned module does not export it", async () => {
  const repo = await changedGuardFixture({
    "packages/core/src/erasure-sentinel.ts":
      "export function unrelatedSentinelExport() { return false; }",
  });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core missing pinned module refuses with files missing", async () => {
  const repo = await changedGuardFixture({ "packages/core/src/erasure-sentinel.ts": null });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_FILES_MISSING/);
});
void test("sentinel core shadowing block local refuses instead of calling the guard", async () => {
  const repo = await realSentinelGuardFixture(
    "import { erasureSentinelSupportFault } from '@egghead/core/erasure-sentinel'; { const erasureSentinelSupportFault = () => {}; erasureSentinelSupportFault(); }",
  );
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_CALL_MISSING/);
});
void test("sentinel core shadowing parameter refuses instead of calling the guard", async () => {
  const repo = await realSentinelGuardFixture(
    "import { erasureSentinelSupportFault } from '@egghead/core/erasure-sentinel'; function wrapper(erasureSentinelSupportFault: () => void) { erasureSentinelSupportFault(); }",
  );
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_CALL_MISSING/);
});
void test("sentinel core competing binding forms conservatively invalidate the imported local", async () => {
  const web = await realWeb();
  const core = await realCore();
  const imported = "import { erasureSentinelSupportFault } from '@egghead/core/erasure-sentinel';";
  const local = "erasureSentinelSupportFault";
  for (const body of [
    "{ let park; park(); }",
    "{ function park() {} park(); }",
    "{ class park {} park(); }",
    "function wrapper({park}: {park: () => void}) { park(); }",
    "function wrapper([park]: (() => void)[]) { park(); }",
    "try {} catch (park) { park(); }",
    "const {other: park} = {}; park();",
    "const [park] = []; park();",
    "import {unrelated as park} from 'unrelated'; park();",
    "import park from 'unrelated'; park();",
    "import * as park from 'unrelated'; park();",
    "import park = require('unrelated'); park();",
    "const expression = function park() {}; park();",
    "const expression = class park {}; park();",
    "enum park { value } park();",
    "namespace park {} park();",
  ])
    assert.equal(
      guardValueCalled(imported + body.replaceAll("park", local), web, core),
      false,
      body,
    );
  // An unrelated binding name must not cause a false refusal.
  assert.equal(
    guardValueCalled(
      imported + "{ const other = () => {}; other(); } erasureSentinelSupportFault();",
      web,
      core,
    ),
    true,
  );
});
void test("sentinel core web imports refuse trailing slash and dot suffixes", async () => {
  await sequence(["./erasure-sentinel/.", "./erasure-sentinel/"], async (specifier) => {
    const repo = await changedGuardFixture({
      [SENTINEL_GUARD_FILES.module]: await realWeb(),
      "apps/web/src/subscriptions/checkout-customer.ts": `import { assertCheckoutNotErasureSentinel } from '${specifier}'; assertCheckoutNotErasureSentinel();`,
    });
    await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
  });
});
void test("sentinel core default declarations are not named guard exports", async () => {
  const repo = await changedGuardFixture({
    "packages/core/src/erasure-sentinel.ts": "export default function sentinelCheck() {}",
    "apps/web/src/subscriptions/checkout-customer.ts":
      "import { sentinelCheck } from '@egghead/core/erasure-sentinel'; sentinelCheck();",
  });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
  const content = "import { sentinelCheck } from './erasure-sentinel'; sentinelCheck();";
  assert.equal(
    guardValueCalled(content, "export default function sentinelCheck() {}", await realCore()),
    false,
  );
});
void test("sentinel core ambient function has no runtime named export", async () => {
  const repo = await changedGuardFixture({
    "packages/core/src/erasure-sentinel.ts": "export declare function sentinelCheck(): void;",
    "apps/web/src/subscriptions/checkout-customer.ts":
      "import { sentinelCheck } from '@egghead/core/erasure-sentinel'; sentinelCheck();",
  });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core runtime named export allowlist excludes non-runtime and indirect forms", () => {
  const consumer =
    "import { sentinelCheck } from '@egghead/core/erasure-sentinel'; sentinelCheck();";
  for (const moduleText of [
    "export declare function sentinelCheck(): void;",
    "export function sentinelCheck(): void;",
    "export default function sentinelCheck() {}",
    "function sentinelCheck() {} export { sentinelCheck };",
    "export { sentinelCheck } from 'other';",
    "export * from 'other';",
    "export * as sentinelCheck from 'other';",
    "function sentinelCheck() {} export = sentinelCheck;",
    "export namespace sentinelCheck { export function guard() {} }",
    "declare module 'nested' { export function sentinelCheck() {} }",
    "export import sentinelCheck = require('other');",
    "export type sentinelCheck = () => void;",
    "export interface sentinelCheck {}",
    "export type { sentinelCheck } from 'other';",
    "export function* sentinelCheck() {}",
    "export async function* sentinelCheck() {}",
    "export class sentinelCheck { guard() {} }",
    "export class Other { sentinelCheck() {} }",
    "export declare const sentinelCheck: () => void;",
    "export declare const sentinelCheck = () => {};",
    "export declare let sentinelCheck = function() {};",
    "export var sentinelCheck = () => {};",
    "export const sentinelCheck = function*() {};",
    "export let sentinelCheck = async function*() {};",
    "export const sentinelCheck = { guard() {} };",
    "export const sentinelCheck = other;",
    "const sentinelCheck = () => {};",
    "export default () => {};",
    "export const sentinelCheck = () => {};",
    "export let sentinelCheck = () => {};",
    "export const sentinelCheck = function() {};",
    "export let sentinelCheck = function named() {};",
    "export const sentinelCheck = async () => {};",
    "export let sentinelCheck = async function() {};",
    "export using sentinelCheck = () => {};",
    "export using sentinelCheck = function() {};",
    "export await using sentinelCheck = () => {};",
    "export await using sentinelCheck = function() {};",
    "export var sentinelCheck = function() {};",
  ])
    assert.equal(guardValueCalled(consumer, "", moduleText), false, moduleText);
  for (const moduleText of [
    "export function sentinelCheck() {}",
    "export async function sentinelCheck() {}",
    "export function sentinelCheck(): void; export function sentinelCheck() {}",
  ])
    assert.equal(guardValueCalled(consumer, "", moduleText), true, moduleText);
});
void test("sentinel core arguments alias is not a guard import", async () => {
  const repo = await changedGuardFixture({
    "packages/core/src/erasure-sentinel.ts": "export function sentinelCheck() {}",
    "apps/web/src/subscriptions/checkout-customer.ts":
      "import { sentinelCheck as arguments } from '@egghead/core/erasure-sentinel'; function wrapper() { arguments(); }",
  });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core aliased real guard refuses as an import", async () => {
  const repo = await realSentinelGuardFixture(
    "import { erasureSentinelSupportFault as park } from '@egghead/core/erasure-sentinel'; park();",
  );
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core syntactically invalid consumer refuses before import evidence", async () => {
  const repo = await realSentinelGuardFixture(
    "import { erasureSentinelSupportFault } from '@egghead/core/erasure-sentinel'; erasureSentinelSupportFault(); const = ;",
  );
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_IMPORT_MISSING/);
});
void test("sentinel core arguments and eval locals refuse even as unaliased exports", () => {
  for (const name of ["arguments", "eval"]) {
    assert.equal(
      guardValueCalled(
        `import { ${name} } from '@egghead/core/erasure-sentinel'; ${name}();`,
        "",
        `export function ${name}() {}`,
      ),
      false,
    );
  }
});
void test("sentinel core empty pinned module refuses with files missing", async () => {
  const repo = await changedGuardFixture({ "packages/core/src/erasure-sentinel.ts": "" });
  await assert.rejects(verifySentinelGuard(repo.sha, repo.dir), /SENTINEL_GUARD_FILES_MISSING/);
});
