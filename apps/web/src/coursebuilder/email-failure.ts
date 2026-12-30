/** Postmark was asked, and we can't tell whether the email went. After any other failure
 * it certainly didn't: Postmark was never asked, or it refused. */
export class EmailUnansweredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EmailUnansweredError";
  }
}

/** Postmark answered that it doesn't take this email. */
export class EmailRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailRefusedError";
  }
}

/** Postmark sends nothing to this address since a bounce, a complaint or a hold somebody
 * put on it. `lifted` when it took the hold off, and the email didn't go all the same. */
export class EmailHeldError extends Error {
  constructor(readonly lifted = false) {
    super(`Postmark holds this address back${lifted ? ", although it lifted the hold" : ""}`);
    this.name = "EmailHeldError";
  }
}

/** Why an email didn't go out, for the log. A closed list: never a provider's own words. */
export type EmailFailureCause = "held" | "held-lifted" | "refused" | "unanswered" | "other";

export function emailFailureCause(error: unknown): EmailFailureCause {
  if (error instanceof EmailHeldError) return error.lifted ? "held-lifted" : "held";
  if (error instanceof EmailRefusedError) return "refused";
  if (error instanceof EmailUnansweredError) return "unanswered";
  return "other";
}

/** For senders whose own alarm is one fixed line. This one comes with it and says why. */
export function logEmailFailureCause(error: unknown) {
  console.warn(`[email] An email somebody asked for failed cause=${emailFailureCause(error)}`);
}
