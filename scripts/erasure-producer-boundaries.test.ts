import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { hasCustomerIoProducer, hasHttpTransportCapability } from "./customer-io-producer-fence";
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

void test("producer fence detects static imports, require, dynamic import and event constants", () => {
  for (const code of [
    'import Client from "customerio-node"',
    'const x = require("customerio-node")',
    'await import("@customerio/cdp")',
    'const event = "customer.io/identify"',
    'fetch("https://track-eu.customer.io/api/v1/customers")',
    'fetch("https://api.eu.customer.io/v1")',
    'fetch("https://track.customer.io./v1")',
    'fetch("https://api%2ecustomer.io/v1")',
    'const domain = "customer" + ".io"; fetch("https://track." + domain)',
    'const domain = "customer"; const host = `https://api.eu.${domain}.io/v1`; fetch(host)',
    'new URL(["https://api.", "customer", ".io/v1"].join(""))',
    'const pieces = ["customer", "io"]; fetch("https://track." + pieces.join("."))',
    'import Client from "\\x63ustomerio-node"',
  ])
    assert.equal(hasCustomerIoProducer(code), true);
  assert.equal(hasCustomerIoProducer('const neutral = "synthetic"'), false);
});
void test("dynamic/assembled destinations cannot add or change an unreviewed raw HTTP transport", () => {
  for (const code of [
    "fetch(process.env.MARKETING_URL)",
    'const sender = globalThis["fe" + "tch"]; sender(runtimeUrl)',
    'import { request } from "node:https"; request(runtimeUrl)',
    'const http = require("undici"); http.request(runtimeUrl)',
  ])
    assert.equal(hasHttpTransportCapability(code), true);
  const pins = z
    .record(z.string(), z.string().regex(/^[a-f0-9]{64}$/))
    .parse(JSON.parse(source("scripts/contracts/customer-io-transport-pins.json")));
  const files = [
    ...runtimeFiles("apps/web/src"),
    ...runtimeFiles("apps/builder-egghead/src"),
    ...runtimeFiles("packages"),
    ...runtimeFiles("scripts"),
  ];
  const failures = files
    .filter((file) => file !== "apps/web/src/coursebuilder/customer-io.ts")
    .flatMap((file) => {
      const code = source(file);
      if (!hasHttpTransportCapability(code)) return [];
      return pins[file] === createHash("sha256").update(code).digest("hex") ? [] : [file];
    });
  assert.deepEqual(
    failures,
    [],
    "Unreviewed transport could send customer data to an assembled destination. Put Customer.io behind its guarded seam; review other owned transport changes before updating an exact whole-file pin.",
  );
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
  assert.match(
    registry,
    /filter\([\s\S]*!matchesErasureWorkflowId\(\s*config\.id,\s*['"]send-post-purchase-email['"]/,
  );
  assert.match(registry, /knownNonPaid[\s\S]*\? handler[\s\S]*: parkUnprovedWorkflow/);
  assert.match(registry, /\bpostPurchaseEmail\b/);
  assert.match(registry, /guardPaidOrder\(handler,\s*isSuppressedPaidIdentity\)/);
  assert.match(
    registry,
    /assertErasureWorkflowIds\(\s*courseBuilderCoreFunctions,\s*inngest\.id,?\s*\)/,
  );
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
void test("imports retain original lift epochs and compare original source creation, never an active-only lookup", () => {
  const code = source("apps/web/src/access/erasure-suppression.ts");
  assert.match(code, /SELECT hmac, UNIX_TIMESTAMP\(liftedAt\) AS liftEpoch/);
  assert.doesNotMatch(code, /FROM egghead_ErasureSuppression WHERE liftedAt/);
  assert.match(code, /suppressionSnapshotContains/);
});
