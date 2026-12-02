import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), "utf8");
function runtimeFiles(path: string): string[] {
  return readdirSync(new URL(path, root), { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory())
      return [
        "node_modules",
        "dist",
        ".next",
        ".turbo",
        "coverage",
        ".agent_sources",
        ".agent-sources",
      ].includes(entry.name)
        ? []
        : runtimeFiles(child);
    return /\.[cm]?[jt]sx?$/.test(child) && !/\.(test|spec)\./.test(child) ? [child] : [];
  });
}

function hasCustomerIoProducer(code: string) {
  return /(?:(?:from\s*|(?:require|import)\s*\(\s*)["'](?:customerio|@customerio)\b|(?:track|api)\.customer\.io|["']customer\.io\/(?:identify|track))/.test(
    code,
  );
}
void test("producer fence detects static imports, require, dynamic import and event constants", () => {
  for (const code of [
    'import Client from "customerio-node"',
    'const x = require("customerio-node")',
    'await import("@customerio/cdp")',
    'const event = "customer.io/identify"',
  ])
    assert.equal(hasCustomerIoProducer(code), true);
  assert.equal(hasCustomerIoProducer('const neutral = "synthetic"'), false);
});
void test("standalone CB has no Customer.io producer outside the named guarded seam", () => {
  const offenders = [
    ...runtimeFiles("apps/web/src"),
    ...runtimeFiles("apps/builder-egghead/src"),
    ...runtimeFiles("packages"),
    ...runtimeFiles("scripts"),
  ]
    .filter((file) => file !== "apps/web/src/coursebuilder/customer-io.ts")
    .filter((file) => hasCustomerIoProducer(source(file)));
  assert.deepEqual(
    offenders,
    [],
    "Customer.io identify must enter the erasure-checked seam before emitting or upserting",
  );
  const seam = source("apps/web/src/coursebuilder/customer-io.ts");
  assert.match(seam, /runtimeSuppressionCheck\("marketing"\)/);
});
void test("installed generic providers cannot bypass the app guard or re-register the stock purchase sender", () => {
  const registry = source("apps/builder-egghead/src/inngest/inngest.config.ts");
  assert.match(registry, /filter\([\s\S]*config\.id\s*!==\s*['"]send-post-purchase-email['"]/);
  assert.match(registry, /\bpostPurchaseEmail\b/);
  assert.match(registry, /guardMissingKeyCreation\(handler\)/);
  assert.doesNotMatch(
    source("apps/builder-egghead/src/inngest/inngest.server.ts"),
    /\bemailProvider\s*:/,
  );
  const config = source("apps/builder-egghead/src/coursebuilder/course-builder-config.ts");
  assert.match(config, /adapter:\s*courseBuilderAdapter/);
  assert.match(
    source("apps/builder-egghead/src/db/index.ts"),
    /guardVerificationToken\(\s*checkSdkMail/,
  );
  assert.doesNotMatch(source("apps/web/src/coursebuilder/config.ts"), /\bemailProvider\b/);
  assert.doesNotMatch(source("apps/web/src/inngest/config.ts"), /courseBuilderCoreFunctions/);
});
void test("the auto-newsletter user-created workflow stays unregistered until explicit consent is implemented", () => {
  const registry = source("apps/builder-egghead/src/inngest/inngest.config.ts");
  assert.doesNotMatch(registry, /(?:user-created|\buserCreated\b)/);
});
void test("builder generic and invitation sends use the all-tombstone boundary", () => {
  for (const path of [
    "apps/builder-egghead/src/inngest/functions/instructor-invite-created.ts",
    "apps/builder-egghead/src/inngest/functions/user-created.ts",
    "apps/builder-egghead/src/coursebuilder/send-email.ts",
  ])
    assert.match(source(path), /isSuppressedRecipient/);
  assert.match(
    source("apps/builder-egghead/src/coursebuilder/erasure-suppression.ts"),
    /isSuppressedRecipient = recipientCheck\(['"]marketing['"]\)/,
  );
  assert.match(
    source("apps/builder-egghead/src/db/index.ts"),
    /checkSdkMail = suppressionCheck\(['"]marketing['"]\)/,
  );
});
void test("web has no generic SDK email provider; only requested links enter the sign-in seam", () => {
  assert.doesNotMatch(source("apps/web/src/coursebuilder/config.ts"), /\bemailProvider\b/);
  assert.match(source("apps/web/src/coursebuilder/email-provider.ts"), /await sendSignInEmail\(/);
  assert.doesNotMatch(source("apps/web/src/coursebuilder/email-provider.ts"), /\bsendEmail\b/);
});
void test("the beta auth writer factory has no caller outside its storage facade and tests", () => {
  const callers = runtimeFiles("apps/web/src").filter(
    (file) =>
      file !== "apps/web/src/db/adapter.ts" && /\bgetAuthCourseBuilderAdapter\b/.test(source(file)),
  );
  assert.deepEqual(callers, ["apps/web/src/server/beta-auth-storage.ts"]);
});
void test("imports retain lifted tombstones rather than accepting account lift as import authority", () => {
  const code = source("apps/web/src/access/erasure-suppression.ts");
  assert.match(code, /"SELECT hmac FROM egghead_ErasureSuppression"/);
  assert.doesNotMatch(code, /SELECT hmac FROM egghead_ErasureSuppression WHERE liftedAt/);
});
