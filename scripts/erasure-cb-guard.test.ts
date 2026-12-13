import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile, mkdir } from "node:fs/promises";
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
        guardValueCalled(await readFile(new URL(`../${file}`, import.meta.url), "utf8"), web, core),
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
    guardValueCalled(handler, web, core),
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
void test("sentinel core aliases require calls and type-only or wrong-module imports refuse", async () => {
  const web = await realWeb();
  const core = await realCore();
  const from = "'@egghead/core/erasure-sentinel'";
  assert.equal(
    guardValueCalled(
      `import {erasureSentinelSupportFault as park} from ${from}; park({customerId:null,key:undefined});`,
      web,
      core,
    ),
    true,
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
