import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getEnv } from "../env";
import { isReadOnlyBeta } from "../runtime";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";

const POSTMARK_EMAIL_ENDPOINT = "https://api.postmarkapp.com/email";
const marketingCheck = runtimeSuppressionCheck("marketing");
const requestedLinkCheck = runtimeSuppressionCheck("send");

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
  // Callers may impose more restrictions, never replace the ledger/key fence.
  const isSuppressed: SuppressionCheck = async (recipient) =>
    (await marketingCheck(recipient)) || (await options.isSuppressed?.(recipient)) === true;
  return deliverEmail(email, { ...options, isSuppressed });
}

/** Only the sign-in provider uses this boundary; general beta mail stays disabled. */
export async function sendSignInEmail(email: OutboundEmail, options: SendEmailOptions) {
  if (!isAuthEnabled()) return { status: "disabled" } as const;
  requireBetaAuthSuppressionKey();
  if (isBetaAuthEnabled()) {
    if (!isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) return { status: "disabled" } as const;
    // Opted-in beta does not inherit standard-mode lift or own-form permission.
    if (await marketingCheck(email.to)) return { status: "erased" } as const;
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
    isSuppressed = requestedLinkCheck,
  }: SendEmailOptions,
) {
  if (await isSuppressed(email.to)) {
    log("erasure_suppression: delivery refused");
    return { status: "erased" } as const;
  }

  if (!deliveryEnabled) {
    log(formatSuppressedEmail(email));
    return { status: "suppressed" } as const;
  }

  if (!apiKey) {
    throw new Error("SEND_EMAILS=true requires POSTMARK_API_KEY");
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
