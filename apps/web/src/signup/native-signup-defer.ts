import type { SignupQuote } from "./signup-discount";
import type { TeamSelection } from "../subscriptions/team-pricing";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  deferLoginOnlyDelivery,
  deferLoginOnlyToken,
  withLoginOnlyDeferredWork,
} from "../coursebuilder/login-only-deferred-work";
import { sendAccountEmail, sendEmail, sendReturnEmail } from "../coursebuilder/email-delivery";
import { EmailUnansweredError, logEmailFailureCause } from "../coursebuilder/email-failure";
import type { HoldLift } from "../coursebuilder/send-window";
import { getEnv } from "../env";
import type { ProInterval } from "../subscriptions/public-offer";
import {
  planSignupStartEmail,
  type SignupStartPlan,
  type SignupStartPlanDeps,
} from "./native-signup-start";
import { signupEmail } from "./signup-emails";
import { isAsciiEmail } from "./stored-email";

/** Every accepted start lands here, whatever its route. */
export const SIGNUP_CHECK_EMAIL_PATH = "/pricing/check-email";

// Every alarm line ends in `alert=<code>`, so one log monitor covers them all.
export const SIGNUP_START_FAILURE = "[signup] Native signup start failed alert=signup-start-failed";
export const SIGNUP_EMAIL_FAILURE = "[signup] Native signup email failed alert=signup-email-failed";

const email = z.email().max(254);
const pressName = z.string().regex(/^[\w.-]{16,64}$/);

/** The submitted start form: an email the buyer has seen and confirmed.
 * Validation errors name a field, never the value.
 */
export function acceptSignupStart(
  form: Pick<FormData, "get">,
):
  | { ok: true; emailNormalized: string; press?: string }
  | { ok: false; error: "invalid-email" | "unconfirmed" } {
  const raw = form.get("email");
  const normalized = typeof raw === "string" ? normalizeSuppressionEmail(raw) : "";
  // PR 172 H3: ASCII only, whatever the email parser allows, checked on the
  // address as typed: lowercasing turns U+212A KELVIN SIGN into ASCII "k". The
  // same field error for every such address, before any lookup; nothing is sent.
  if (
    typeof raw !== "string" ||
    !isAsciiEmail(raw.trim()) ||
    !isAsciiEmail(normalized) ||
    !email.safeParse(normalized).success
  )
    return { ok: false, error: "invalid-email" };
  if (form.get("confirmed") !== "1") return { ok: false, error: "unconfirmed" };
  // A page from before this field, or a value that isn't one: every request counts.
  const press = pressName.safeParse(form.get("press")).data;
  return { ok: true, emailNormalized: normalized, ...(press ? { press } : {}) };
}

export type SignupStartSend = (
  plan: SignupStartPlan,
  to: string,
  liftHold: HoldLift,
) => Promise<void>;

/** For someone who has an account or has paid. A lifted address gets these two at most: its
 * route finds the account first, or there is no email. */
const ACCOUNT_MAIL: ReadonlySet<SignupStartPlan["kind"]> = new Set(["sign_in", "payment_received"]);

/** Postmark through the shared delivery path, which re-checks suppression. */
export const deliverSignupStartEmail = (plan: SignupStartPlan, to: string, liftHold: HoldLift) => {
  const from = getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>";
  if ("blocked" in plan)
    return sendReturnEmail(signupEmail({ ...plan, to, from }), {
      apiKey: getEnv("POSTMARK_API_KEY"),
    });
  const send = ACCOUNT_MAIL.has(plan.kind) ? sendAccountEmail : sendEmail;
  return send(signupEmail({ ...plan, to, from }), {
    apiKey: getEnv("POSTMARK_API_KEY"),
    // The note without a link isn't what they asked for.
    liftHold: "url" in plan ? liftHold : undefined,
  });
};

export const sendSignupStartEmail: SignupStartSend = async (plan, to, liftHold) => {
  await deliverSignupStartEmail(plan, to, liftHold);
};

/** A start whose email certainly didn't go doesn't use up one of the few this address
 * gets. */
async function planStart(
  input: Parameters<typeof planSignupStartEmail>[0],
  deps: SignupStartPlanDeps,
) {
  try {
    return await planSignupStartEmail(input, deps);
  } catch (error) {
    await deps.giveBackEmail();
    throw error;
  }
}
async function deliverStart<T>(deps: SignupStartPlanDeps, deliver: () => Promise<T>) {
  // Before the call, which can take longer than the press is held.
  await deps.emailSent();
  try {
    return await deliver();
  } catch (error) {
    logEmailFailureCause(error);
    // After no answer the email may have gone, so it still counts.
    if (!(error instanceof EmailUnansweredError)) await deps.giveBackEmail();
    throw error;
  }
}

/**
 * The start, run now rather than deferred, for a click whose holder proved the
 * link (continueSignupCheckout's reissue), so the click can say whether the
 * email went. `sent` only for a checkout link that delivery sent, or logged
 * where delivery is switched off. Anything else is `refused` and the buyer
 * starts again from pricing, which routes them afresh: another route, an
 * erased or held address, or the limit on emails. A failure throws to the caller.
 * `deps` must use the request's pool, inside withLoginOnlyRequestPhase.
 */
export async function sendSignupStartNow(
  input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval;
    readonly quote: SignupQuote;
    readonly returnTo?: string | null | undefined;
    readonly origin: string;
  },
  deps: SignupStartPlanDeps,
  deliver: (
    plan: SignupStartPlan,
    to: string,
    liftHold: HoldLift,
  ) => Promise<{ readonly status: string }> = deliverSignupStartEmail,
): Promise<"sent" | "refused"> {
  const planned = await planStart(input, deps);
  if (planned?.kind === "continue_checkout") {
    const { status } = await deliverStart(deps, () =>
      deliver(planned, input.emailNormalized, deps.liftHold),
    );
    if (status === "sent" || status === "suppressed") return "sent";
  }
  // Nothing went, so it doesn't count against what the pricing page sends them next.
  await deps.giveBackEmail();
  return "refused";
}

/**
 * Hand the start to the bounded deferred pipeline and return at once: routing,
 * token issuance and delivery all run after the response closes, so every
 * email gets the same response in roughly the same time. Failures log a fixed
 * line with no address, route or cause, and send nothing.
 */
export async function deferSignupStart(
  input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval | null;
    readonly team?: TeamSelection;
    readonly quote?: SignupQuote;
    readonly returnTo?: string | null | undefined;
    readonly origin: string;
    readonly press?: string | undefined;
  },
  deps: () => SignupStartPlanDeps,
  send: SignupStartSend = sendSignupStartEmail,
) {
  await withLoginOnlyDeferredWork(async () => {
    const start: { plan: SignupStartPlan | null; deps?: SignupStartPlanDeps } = { plan: null };
    deferLoginOnlyToken(async () => {
      try {
        start.deps = deps();
        start.plan = await planStart(input, start.deps);
      } catch {
        console.error(SIGNUP_START_FAILURE);
        return false;
      }
      return start.plan !== null;
    });
    deferLoginOnlyDelivery(async () => {
      const { plan, deps: own } = start;
      if (!plan || !own) return;
      try {
        await deliverStart(own, () => send(plan, input.emailNormalized, own.liftHold));
      } catch {
        console.error(SIGNUP_EMAIL_FAILURE);
      }
    });
  });
}
