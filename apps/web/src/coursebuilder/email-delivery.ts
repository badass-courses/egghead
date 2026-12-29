import { setTimeout } from "node:timers/promises";
import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import {
  accountMailSuppressionCheck,
  runtimeSuppressionCheck,
} from "../access/erasure-suppression";
import { getEnv } from "../env";
import { isLoginOnlyCanary } from "./login-only-canary";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";

const POSTMARK_EMAIL_ENDPOINT = "https://api.postmarkapp.com/email";

/** Postmark was asked, and we can't tell whether the email went. After any other failure
 * it certainly didn't: Postmark was never asked, or it refused. */
export class EmailUnansweredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailUnansweredError";
  }
}
/** Ask Postmark once. Nothing but this call may fail with an EmailUnansweredError, and
 * nobody may wrap one in another error: the limit would then not count an email that may
 * have gone. */
export async function askPostmark(request: () => Promise<Pick<Response, "ok" | "status">>) {
  const { ok, status } = await request().catch((cause: unknown) => {
    throw new EmailUnansweredError("Postmark request failed without an answer", { cause });
  });
  if (ok) return;
  const message = `Postmark request failed with status ${status}`;
  // 408 says only that something on the way stopped waiting.
  if (status >= 400 && status < 500 && status !== 408) throw new Error(message);
  throw new EmailUnansweredError(message);
}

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

export function formatSuppressedEmail(_email: OutboundEmail) {
  return "EMAIL DELIVERY SUPPRESSED: preview withheld count=1";
}

export function formatMagicSignInLink(_url: string) {
  return "MAGIC SIGN-IN LINK SUPPRESSED: credential logging disabled count=1";
}

export async function sendEmail(email: OutboundEmail, options: SendEmailOptions) {
  if (isReadOnlyBeta()) return { status: "disabled" } as const;
  const requiredCheck = runtimeSuppressionCheck("send");
  return deliverEmail(email, {
    ...options,
    // A caller may restrict generic mail further, never replace the ledger.
    isSuppressed: async (recipient) => {
      if (await requiredCheck(recipient)) return true;
      if (!options.isSuppressed) return false;
      if (await options.isSuppressed(recipient)) return true;
      // An awaited caller/enqueue hook cannot preserve stale permission.
      return requiredCheck(recipient);
    },
  });
}

/** Mail that someone with an account here just asked for, and the invitation a team owner
 * sends them. It alone also reaches an address whose suppression was lifted. Never use it
 * for anything else. */
export async function sendAccountEmail(
  email: OutboundEmail,
  options: Omit<SendEmailOptions, "isSuppressed">,
) {
  if (isReadOnlyBeta()) return { status: "disabled" } as const;
  return deliverEmail(email, { ...options, isSuppressed: accountMailSuppressionCheck() });
}

/** Shared fixture-only refusal; no storage access and never provider HTTP. */
export async function refuseSyntheticLoginOnlyDelivery(recipient: string) {
  // A preview-only, synthetic-address failure probe for Vercel after() proof.
  // Never send the probe to Postmark, and never enable it for ordinary users.
  if (isLoginOnlyCanary() && getEnv("EGGHEAD_LOGIN_ONLY_FORCE_SYNTHETIC_SEND_FAILURE") === "1") {
    const preview = process.env["VERCEL_ENV"] === "preview";
    const local =
      getEggheadRuntime() === "local" &&
      process.env["VERCEL"] !== "1" &&
      process.env["VERCEL_ENV"] === undefined;
    if (!preview && !local) throw new Error("Synthetic mail probe is unavailable");
    if (!/^sec-test\+eh-[a-z0-9._-]+@qa\.ratking\.sh$/i.test(recipient))
      throw new Error("Synthetic mail probe requires a fixture address");
    await setTimeout(250);
    throw new Error("Synthetic mail delivery failure");
  }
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

  await refuseSyntheticLoginOnlyDelivery(email.to);

  const body = JSON.stringify({
    From: email.from,
    To: email.to,
    Subject: email.subject,
    TextBody: email.text,
    HtmlBody: email.html,
    MessageStream: "outbound",
  });
  await askPostmark(() =>
    fetchEmail(POSTMARK_EMAIL_ENDPOINT, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": apiKey,
      },
      body,
    }),
  );
  return { status: "sent" } as const;
}
