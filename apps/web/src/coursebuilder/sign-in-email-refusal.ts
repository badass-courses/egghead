import type { SignInEmailRefusal } from "@egghead/core/email-identity";

/** Where a look-alike sign-in email was refused (sec-20261214-057). */
export type SignInEmailRefusalStage = "request" | "callback" | "github";

export const SIGN_IN_EMAIL_REFUSED_EVENT = "auth.signin_email_refused";

/**
 * One structured line per refusal, in the shape of the app's other
 * operational events (`{ event, reason, ... }`). It never carries the
 * address, a hash of it or a user id: `reason` describes only the rule
 * the address broke. Logging is best effort: a failing logger must never
 * change the sign-in answer, so its errors are swallowed.
 */
export function reportSignInEmailRefused(
  stage: SignInEmailRefusalStage,
  reason: SignInEmailRefusal,
) {
  try {
    console.warn(JSON.stringify({ event: SIGN_IN_EMAIL_REFUSED_EVENT, reason, stage }));
  } catch {
    // Best effort; the refusal itself already happened.
  }
}
