import { after } from "next/server";
import { emailFailureCause } from "./email-failure";

export const LOGIN_ONLY_EMAIL_FAILURE = "[auth] Login-only email delivery failed";

/** `cause` is one of a few fixed words. */
const logFailure = (error?: unknown) =>
  console.error(
    `${LOGIN_ONLY_EMAIL_FAILURE} cause=${emailFailureCause(error)} alert=signin-email-not-sent`,
  );

/** Callback form starts only after Next closes the response, under waitUntil.
 * Catch inside the task: Next must never log a provider cause, address or link.
 * Scheduling failure also uses the same fixed operational failure signal.
 * The request coordinator runs token issuance/binding before delivery here.
 */
export function scheduleLoginOnlyEmail(send: () => void | PromiseLike<void>) {
  try {
    after(async () => {
      try {
        await send();
      } catch (error) {
        logFailure(error);
      }
    });
  } catch {
    logFailure();
  }
}
