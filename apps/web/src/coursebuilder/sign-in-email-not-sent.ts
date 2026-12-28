/** Why an accepted sign-in request sent no email. A closed list. */
export type SignInEmailNotSent = "no_account" | "blocked" | "limit";

export const SIGN_IN_EMAIL_NOT_SENT_EVENT = "auth.signin_email_not_sent";

/**
 * One line per request, so the requests that end without an email can be
 * counted. It never carries the address, a hash of it or a user id. Call it only
 * once the response has gone: whether it logs depends on who asked. A failing
 * logger must not change what happens next, so its errors are swallowed.
 */
export function reportSignInEmailNotSent(reason: SignInEmailNotSent) {
  try {
    console.info(JSON.stringify({ event: SIGN_IN_EMAIL_NOT_SENT_EVENT, reason }));
  } catch {
    // Best effort.
  }
}
