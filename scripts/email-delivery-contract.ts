import {
  formatMagicSignInLink,
  formatSuppressedEmail,
  isEmailDeliveryEnabled,
  sendEmail,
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

async function expectReject(name: string, run: () => Promise<unknown>, expected: string) {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error && error.message.includes(expected)) return pass(name);
    throw error;
  }

  throw new Error(`${name}: expected promise to reject`);
}

const email: OutboundEmail = {
  from: "egghead development <no-reply@egghead.local>",
  to: "developer@example.test",
  subject: "Generic email delivery contract",
  text: "This is the plain-text email body.",
  html: "<p>This is the HTML email body.</p>",
};
const logs: string[] = [];
let fetchCalls = 0;
const fakeFetch: typeof fetch = async () => {
  fetchCalls += 1;
  return new Response(null, { status: 200 });
};
const suppressedResult = await sendEmail(email, {
  apiKey: undefined,
  deliveryEnabled: false,
  fetchEmail: fakeFetch,
  log: (message) => logs.push(message),
});
const fetchCallsAfterSuppression = fetchCalls;
const sentResult = await sendEmail(email, {
  apiKey: "test-postmark-key",
  deliveryEnabled: true,
  fetchEmail: fakeFetch,
});
const suppressedOutput = await formatSuppressedEmail(email);
const magicOutput = await formatMagicSignInLink(
  "http://localhost:3008/api/auth/callback?token=test",
);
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
  assertEqual("suppressed email reports its status", suppressedResult.status, "suppressed"),
  assertEqual("suppressed email does not call Postmark", fetchCallsAfterSuppression, 0),
  assertEqual("suppressed email is logged once", logs.length, 1),
  assertEqual(
    "suppressed email never logs its recipient",
    suppressedOutput.includes(email.to),
    false,
  ),
  assertEqual(
    "suppressed email never logs its subject",
    suppressedOutput.includes(email.subject),
    false,
  ),
  assertEqual("suppressed email never logs its body", suppressedOutput.includes(email.text), false),
  assertEqual("enabled email reports its sent status", sentResult.status, "sent"),
  assertEqual("enabled email calls Postmark once", fetchCalls, 1),
  assertIncludes("magic-link output has a clear label", magicOutput, "MAGIC SIGN-IN LINK"),
  assertEqual(
    "magic-link logs never expose link credentials",
    magicOutput.includes("token=test"),
    false,
  ),
  await expectReject(
    "enabled delivery requires a Postmark key",
    () => sendEmail(email, { apiKey: undefined, deliveryEnabled: true, fetchEmail: fakeFetch }),
    "POSTMARK_API_KEY",
  ),
];

console.log(JSON.stringify({ checks, status: "ok" }));
