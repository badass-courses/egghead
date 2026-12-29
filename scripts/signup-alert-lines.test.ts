import assert from "node:assert/strict";
import { test } from "node:test";
import { scanAlertLines, scanSignupAlertLines } from "./signup-alert-lines";

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

await test("every console.error under the signup code ends in alert=<code>", () => {
  const scan = scanSignupAlertLines(root);
  assert.deepEqual(scan.findings, []);
  // The alarms the signup canary watches. A new one must be added here on purpose.
  assert.deepEqual(scan.codes, [
    "signin-link-failed",
    "signup-checkout-failed",
    "signup-email-failed",
    "signup-new-link-failed",
    "signup-start-failed",
    "signup-welcome-failed",
  ]);
});

await test("the scan catches a bare alarm, a dynamic line, a missing or extra argument and element access", () => {
  const scan = scanAlertLines(
    "fixture.ts",
    [
      'const BARE = "[signup] Something failed";',
      'const OK = "[signup] Fine" + " alert=fine";',
      "export function run(email: string, error: unknown) {",
      "  console.error(BARE);",
      "  console.error(`[signup] ${email} alert=leak`);",
      "  console.error();",
      "  console.error(OK);",
      '  console.error("[signup] Broken alert=Bad Code");',
      "  console.error(OK, error);",
      '  console["error"](OK);',
      "}",
    ].join("\n"),
  );
  assert.deepEqual(scan.codes, ["fine"]);
  assert.deepEqual(
    scan.findings.map((finding) => [finding.line, finding.reason]),
    [
      [4, "line does not end in alert=<code>"],
      [5, "first argument is not a fixed string"],
      [6, "first argument is not a fixed string"],
      [8, "line does not end in alert=<code>"],
      [9, "more than one argument"],
      [10, "console accessed by element"],
    ],
  );
});
