import {
  formatMagicSignInLink,
  formatSuppressedEmail,
  isEmailDeliveryEnabled,
  type OutboundEmail,
} from "../apps/web/src/coursebuilder/email-delivery";
import { isEmailAuthEnabled } from "../apps/web/src/coursebuilder/email-auth";

type ContractCheck = {
  name: string;
  pass: true;
};

function pass(name: string): ContractCheck {
  return { name, pass: true };
}

function assertEqual(name: string, actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  }

  return pass(name);
}

function assertIncludes(name: string, actual: string, expected: string) {
  if (!actual.includes(expected)) {
    throw new Error(`${name}: expected string to include ${expected}`);
  }

  return pass(name);
}

const email: OutboundEmail = {
  from: "egghead development <no-reply@egghead.local>",
  to: "developer@example.test",
  subject: "A useful development message",
  text: "This is the plain-text email body.",
  html: "<p>This is the HTML email body.</p>",
};
// Actual sender/ledger/HTTP behavior is exercised by the same email:contract
// command in generic-mail-erasure.test.ts, not bypassed by a false callback.
const suppressedOutput = formatSuppressedEmail(email);
const magicOutput = formatMagicSignInLink("http://localhost:3008/api/auth/callback?token=test");
const postmarkConfiguration = {
  postmarkApiKey: "test-postmark-key",
  postmarkFromEmail: "egghead <team@egghead.io>",
};

const checks = [
  assertEqual(
    "email delivery defaults off when the gate is missing",
    isEmailDeliveryEnabled(),
    false,
  ),
  assertEqual(
    "email delivery accepts an explicit true value",
    isEmailDeliveryEnabled(" TRUE "),
    true,
  ),
  assertEqual("email delivery rejects non-true values", isEmailDeliveryEnabled("1"), false),
  assertEqual(
    "local email auth supports suppressed delivery",
    isEmailAuthEnabled({
      deliveryEnabled: false,
      postmarkApiKey: undefined,
      postmarkFromEmail: undefined,
      runtime: "local",
    }),
    true,
  ),
  assertEqual(
    "local email auth requires Postmark configuration when delivery is enabled",
    isEmailAuthEnabled({
      deliveryEnabled: true,
      postmarkApiKey: undefined,
      postmarkFromEmail: undefined,
      runtime: "local",
    }),
    false,
  ),
  assertEqual(
    "beta email auth requires delivery to be enabled",
    isEmailAuthEnabled({
      deliveryEnabled: false,
      runtime: "beta",
      ...postmarkConfiguration,
    }),
    false,
  ),
  assertEqual(
    "beta email auth requires complete Postmark configuration",
    isEmailAuthEnabled({
      deliveryEnabled: true,
      postmarkApiKey: "test-postmark-key",
      postmarkFromEmail: undefined,
      runtime: "beta",
    }),
    false,
  ),
  assertEqual(
    "beta email auth is enabled with delivery and Postmark configured",
    isEmailAuthEnabled({
      deliveryEnabled: true,
      runtime: "beta",
      ...postmarkConfiguration,
    }),
    true,
  ),
  assertEqual(
    "production email auth requires configured delivery",
    isEmailAuthEnabled({
      deliveryEnabled: true,
      runtime: "production",
      ...postmarkConfiguration,
    }),
    true,
  ),
  assertEqual(
    "production email auth rejects suppressed delivery",
    isEmailAuthEnabled({
      deliveryEnabled: false,
      runtime: "production",
      ...postmarkConfiguration,
    }),
    false,
  ),
  assertEqual("suppressed preview omits recipient", suppressedOutput.includes(email.to), false),
  assertEqual("suppressed preview omits subject", suppressedOutput.includes(email.subject), false),
  assertEqual("suppressed preview omits body", suppressedOutput.includes(email.text), false),
  assertIncludes("suppressed preview is counted", suppressedOutput, "count=1"),
  assertIncludes("magic-link output has a clear label", magicOutput, "MAGIC SIGN-IN LINK"),
  assertEqual("magic-link logs omit bearer credentials", magicOutput.includes("token=test"), false),
];

console.log(JSON.stringify({ checks, status: "ok" }));
