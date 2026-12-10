import { after } from "next/server";

export const LOGIN_ONLY_EMAIL_FAILURE = "[auth] Login-only email delivery failed";

/** Callback form starts only after Next closes the response, under waitUntil.
 * Catch inside the task: Next must never log a provider cause, address or link.
 * Scheduling failure also uses the same fixed operational failure signal.
 * Token issuance/binding is deliberately not part of this callback.
 */
export function scheduleLoginOnlyEmail(send: () => void | PromiseLike<void>) {
  try {
    after(async () => {
      try {
        await send();
      } catch {
        console.error(LOGIN_ONLY_EMAIL_FAILURE);
      }
    });
  } catch {
    console.error(LOGIN_ONLY_EMAIL_FAILURE);
  }
}
