import { setTimeout } from "node:timers/promises";
import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  accountMailSuppressionCheck,
  runtimeSuppressionCheck,
} from "../access/erasure-suppression";
import { getEnv } from "../env";
import { EmailHeldError, EmailRefusedError, EmailUnansweredError } from "./email-failure";
import type { HoldLift } from "./send-window";
import { isLoginOnlyCanary } from "./login-only-canary";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";

const POSTMARK_EMAIL_ENDPOINT = "https://api.postmarkapp.com/email";
const POSTMARK_LIFT_ENDPOINT =
  "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete";
/** Everything Postmark is asked for one requested email, together. The deferred work keeps
 * 30 seconds for the token, the email and this, and 30 more to spare. */
const REQUESTED_EMAIL_MS = 20_000;

/** What Postmark says in a 422 when it sends nothing to an address any more. */
const HeldAnswer = z.object({ ErrorCode: z.literal(406) });

/** Ask Postmark once. Nothing but this call may fail with an EmailUnansweredError, and
 * nobody may wrap one in another error: the limit would then not count an email that may
 * have gone. Only with `readHold` does it wait for a refusal's body, to tell a held
 * address from the rest. */
export async function askPostmark(request: () => Promise<Response>, readHold = false) {
  const response = await request().catch((cause: unknown) => {
    throw new EmailUnansweredError("Postmark request failed without an answer", { cause });
  });
  const { ok, status } = response;
  if (ok) return;
  // It refused, whether we can read why or not.
  if (readHold && status === 422) {
    const held = HeldAnswer.safeParse(await response.json().catch(() => null)).success;
    if (held) throw new EmailHeldError();
  }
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
  /** Only when whoever gets this email just asked for the link in it: a hold on their
   * address is then lifted for it, if this allows. Never for a receipt, a note, an owner's
   * invitation or marketing. */
  liftHold?: HoldLift | undefined;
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

const postEmail = (email: OutboundEmail, request: PostmarkRequest, readHold = false) =>
  askPostmark(
    () =>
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
    readHold,
  );

const LiftAnswer = z.object({ Suppressions: z.tuple([z.object({ Status: z.string() })]) });

/** Ask Postmark to take its hold off this one address. It also answers 200 when it refuses,
 * as it does after a spam complaint. */
async function askForLift(address: string, request: PostmarkRequest) {
  try {
    const response = await request.fetchEmail(
      POSTMARK_LIFT_ENDPOINT,
      postmarkRequest({ Suppressions: [{ EmailAddress: address }] }, request),
    );
    const { ok, status } = response;
    // 429 is too many requests at once, so it says nothing about this address either.
    if (!ok) return status >= 500 || status === 408 || status === 429 ? "unanswered" : "refused";
    const [answer] = LiftAnswer.parse(await response.json()).Suppressions;
    return answer.Status === "Deleted" ? "lifted" : "refused";
  } catch {
    return "unanswered";
  }
}

/**
 * Send now. The caller has asked `isSuppressed` right before.
 *
 * With `liftHold`, it's a link somebody just asked for. One bounce, and Postmark sends
 * nothing to the address any more, so without this they couldn't sign in again. If it's
 * held, ask to lift that and send once more, at most once a day for an address. Whoever is
 * on our own block list keeps the hold, so `isSuppressed` has to be the real one.
 */
export async function sendThroughPostmark(
  email: OutboundEmail,
  {
    apiKey,
    fetchEmail = fetch,
    isSuppressed,
    liftHold,
  }: {
    apiKey: string;
    fetchEmail?: typeof fetch;
    isSuppressed: SuppressionCheck;
    liftHold: HoldLift | undefined;
  },
) {
  if (!liftHold) {
    await postEmail(email, { apiKey, fetchEmail });
    return "sent";
  }
  const request = { apiKey, fetchEmail, signal: AbortSignal.timeout(REQUESTED_EMAIL_MS) };
  try {
    await postEmail(email, request, true);
    return "sent";
  } catch (error) {
    if (!(error instanceof EmailHeldError)) throw error;
  }
  if (await isSuppressed(email.to)) return "erased";
  const giveBack = await liftHold(email.to);
  if (!giveBack) throw new EmailHeldError();
  const lift = await askForLift(email.to, request);
  if (lift === "unanswered") await giveBack();
  if (lift !== "lifted") throw new EmailHeldError();
  // They may have been put on our list since.
  if (await isSuppressed(email.to)) return "erased";
  // Out of time, and not asked a second time: so it certainly didn't go.
  if (request.signal.aborted) throw new EmailHeldError(true);
  await postEmail(email, request, true).catch((error: unknown) => {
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
    liftHold,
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

  const status = await sendThroughPostmark(email, { apiKey, fetchEmail, isSuppressed, liftHold });
  return status === "erased" ? erased() : ({ status } as const);
}
