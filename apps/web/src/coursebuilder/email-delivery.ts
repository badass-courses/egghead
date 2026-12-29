import { setTimeout } from "node:timers/promises";
import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  accountMailSuppressionCheck,
  runtimeSuppressionCheck,
} from "../access/erasure-suppression";
import { getEnv } from "../env";
import { EmailHeldError, EmailRefusedError, EmailUnansweredError } from "./email-failure";
import { isLoginOnlyCanary } from "./login-only-canary";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";

const POSTMARK_EMAIL_ENDPOINT = "https://api.postmarkapp.com/email";
const POSTMARK_LIFT_ENDPOINT =
  "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete";
/** Everything Postmark is asked for one requested email, together. The deferred work keeps
 * 30 seconds for the token, the email and this. */
const REQUESTED_EMAIL_MS = 20_000;

/** What Postmark says in a 422 when it sends nothing to an address any more. */
const HeldAnswer = z.object({ ErrorCode: z.literal(406) });

/** Ask Postmark once. Nothing but this call may fail with an EmailUnansweredError, and
 * nobody may wrap one in another error: the limit would then not count an email that may
 * have gone. */
export async function askPostmark(request: () => Promise<Response>) {
  const response = await request().catch((cause: unknown) => {
    throw new EmailUnansweredError("Postmark request failed without an answer", { cause });
  });
  const { ok, status } = response;
  if (ok) return;
  // It refused, whether we can read why or not.
  if (status === 422 && HeldAnswer.safeParse(await response.json().catch(() => null)).success)
    throw new EmailHeldError();
  const message = `Postmark request failed with status ${status}`;
  // 408 says only that something on the way stopped waiting.
  if (status >= 400 && status < 500 && status !== 408) throw new EmailRefusedError(message);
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
  /** Whoever gets this email just asked for the link in it, so a hold on their address is
   * lifted for it. Never for a receipt, a note, an owner's invitation or marketing. */
  requested?: boolean;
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

type PostmarkRequest = { apiKey: string; fetchEmail: typeof fetch; signal?: AbortSignal };

const postmarkRequest = (body: unknown, { apiKey, signal }: PostmarkRequest) => ({
  method: "POST",
  headers: {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Postmark-Server-Token": apiKey,
  },
  body: JSON.stringify(body),
  ...(signal ? { signal } : {}),
});

const postEmail = (email: OutboundEmail, request: PostmarkRequest) =>
  askPostmark(() =>
    request.fetchEmail(
      POSTMARK_EMAIL_ENDPOINT,
      postmarkRequest(
        {
          From: email.from,
          To: email.to,
          Subject: email.subject,
          TextBody: email.text,
          HtmlBody: email.html,
          MessageStream: "outbound",
        },
        request,
      ),
    ),
  );

/** Postmark answers 200 also when it refuses, for one after a spam complaint. */
const LiftedAnswer = z.object({
  Suppressions: z.tuple([z.object({ Status: z.literal("Deleted") })]),
});

/** Whether Postmark took its hold off this one address. No answer isn't a yes. */
async function liftHold(address: string, request: PostmarkRequest) {
  try {
    const response = await request.fetchEmail(
      POSTMARK_LIFT_ENDPOINT,
      postmarkRequest({ Suppressions: [{ EmailAddress: address }] }, request),
    );
    return response.ok && LiftedAnswer.safeParse(await response.json()).success;
  } catch {
    return false;
  }
}

/**
 * A link somebody just asked for. One bounce, and Postmark sends nothing to the address
 * any more, so without this they couldn't sign in again. If it's held, ask once to lift
 * that and send once more. Whoever is on our own block list keeps the hold.
 *
 * The caller has asked `isSuppressed` right before.
 */
export async function sendRequestedEmail(
  email: OutboundEmail,
  {
    apiKey,
    fetchEmail = fetch,
    isSuppressed,
  }: { apiKey: string; fetchEmail?: typeof fetch; isSuppressed: SuppressionCheck },
) {
  const request = { apiKey, fetchEmail, signal: AbortSignal.timeout(REQUESTED_EMAIL_MS) };
  try {
    await postEmail(email, request);
    return "sent";
  } catch (error) {
    if (!(error instanceof EmailHeldError)) throw error;
  }
  if (await isSuppressed(email.to)) return "erased";
  if (!(await liftHold(email.to, request))) throw new EmailHeldError();
  // They may have been put on our list since.
  if (await isSuppressed(email.to)) return "erased";
  // Out of time, and not asked a second time: so it certainly didn't go.
  if (request.signal.aborted) throw new EmailHeldError(true);
  await postEmail(email, request).catch((error: unknown) => {
    throw error instanceof EmailHeldError ? new EmailHeldError(true) : error;
  });
  console.info("[email] A requested email went after Postmark lifted its hold cause=held-lifted");
  return "sent";
}

async function deliverEmail(
  email: OutboundEmail,
  {
    apiKey,
    deliveryEnabled = isEmailDeliveryEnabled(getEnv("SEND_EMAILS")),
    fetchEmail = fetch,
    log = console.info,
    isSuppressed = runtimeSuppressionCheck("send"),
    requested = false,
  }: SendEmailOptions,
) {
  const erased = () => {
    log("erasure_suppression: delivery refused");
    return { status: "erased" } as const;
  };
  if (await isSuppressed(email.to)) return erased();

  if (!deliveryEnabled) {
    if (isLoginOnlyCanary()) throw new Error("Login-only email delivery is disabled");
    log(formatSuppressedEmail(email));
    return { status: "suppressed" } as const;
  }

  if (!apiKey) {
    throw new Error("SEND_EMAILS=true requires POSTMARK_API_KEY");
  }

  await refuseSyntheticLoginOnlyDelivery(email.to);

  if (!requested) await postEmail(email, { apiKey, fetchEmail });
  else if ((await sendRequestedEmail(email, { apiKey, fetchEmail, isSuppressed })) === "erased")
    return erased();
  return { status: "sent" } as const;
}
