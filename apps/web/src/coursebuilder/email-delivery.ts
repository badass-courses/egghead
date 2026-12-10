import { setTimeout } from "node:timers/promises";
import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getEnv } from "../env";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";

const POSTMARK_EMAIL_ENDPOINT = "https://api.postmarkapp.com/email";

export type OutboundEmail = {
  from: string;
  html: string;
  subject: string;
  text: string;
  to: string;
};

type SendEmailOptions = {
  apiKey: string | undefined;
  deliveryEnabled?: boolean;
  fetchEmail?: typeof fetch;
  log?: (message: string) => void;
  isSuppressed?: SuppressionCheck;
};

export function isEmailDeliveryEnabled(rawValue?: string) {
  return rawValue?.trim().toLowerCase() === "true";
}

export function formatSuppressedEmail(email: OutboundEmail) {
  return [
    "",
    "^^^^^^^^^^^^^^^^ EMAIL DELIVERY SUPPRESSED ^^^^^^^^^^^^^^^^",
    `From: ${email.from}`,
    `To: ${email.to}`,
    `Subject: ${email.subject}`,
    "",
    email.text,
    "^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
    "",
  ].join("\n");
}

export function formatMagicSignInLink(url: string) {
  return [
    "",
    "^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
    "",
    "                    MAGIC SIGN-IN LINK",
    "",
    url,
    "",
    "^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
    "",
  ].join("\n");
}

export async function sendEmail(email: OutboundEmail, options: SendEmailOptions) {
  if (isReadOnlyBeta()) return { status: "disabled" } as const;
  return deliverEmail(email, options);
}

/** Only the sign-in provider uses this boundary; general beta mail stays disabled. */
export async function sendSignInEmail(email: OutboundEmail, options: SendEmailOptions) {
  if (!isAuthEnabled()) return { status: "disabled" } as const;
  requireBetaAuthSuppressionKey();
  if (isLoginOnlyCanary()) requireConstrainedAuth();
  if (isBetaAuthEnabled() && !isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) {
    return { status: "disabled" } as const;
  }
  return deliverEmail(email, options);
}

async function deliverEmail(
  email: OutboundEmail,
  {
    apiKey,
    deliveryEnabled = isEmailDeliveryEnabled(getEnv("SEND_EMAILS")),
    fetchEmail = fetch,
    log = console.info,
    isSuppressed = runtimeSuppressionCheck("send"),
  }: SendEmailOptions,
) {
  if (await isSuppressed(email.to)) {
    log("erasure_suppression: delivery refused");
    return { status: "erased" } as const;
  }

  if (!deliveryEnabled) {
    if (isLoginOnlyCanary()) throw new Error("Login-only email delivery is disabled");
    log(formatSuppressedEmail(email));
    return { status: "suppressed" } as const;
  }

  if (!apiKey) {
    throw new Error("SEND_EMAILS=true requires POSTMARK_API_KEY");
  }

  // A preview-only, synthetic-address failure probe for Vercel after() proof.
  // Never send the probe to Postmark, and never enable it for ordinary users.
  if (isLoginOnlyCanary() && getEnv("EGGHEAD_LOGIN_ONLY_FORCE_SYNTHETIC_SEND_FAILURE") === "1") {
    const preview = process.env["VERCEL_ENV"] === "preview";
    const local =
      getEggheadRuntime() === "local" &&
      process.env["VERCEL"] !== "1" &&
      process.env["VERCEL_ENV"] === undefined;
    if (!preview && !local) throw new Error("Synthetic mail probe is unavailable");
    if (!/^sec-test\+eh-[a-z0-9._-]+@qa\.ratking\.sh$/i.test(email.to))
      throw new Error("Synthetic mail probe requires a fixture address");
    await setTimeout(250);
    throw new Error("Synthetic mail delivery failure");
  }

  const response = await fetchEmail(POSTMARK_EMAIL_ENDPOINT, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Postmark-Server-Token": apiKey,
    },
    body: JSON.stringify({
      From: email.from,
      To: email.to,
      Subject: email.subject,
      TextBody: email.text,
      HtmlBody: email.html,
      MessageStream: "outbound",
    }),
  });

  if (!response.ok) {
    throw new Error(`Postmark request failed with status ${response.status}`);
  }

  return { status: "sent" } as const;
}
