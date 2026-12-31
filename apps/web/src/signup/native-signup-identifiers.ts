// Shared names for the native signup intent and its tokens. The CB erasure
// pass imports these, so the writer and the eraser cannot drift.
// No runtime or database dependency here.

export const NATIVE_SIGNUP_INTENT_TABLE = "egghead_NativeSignupIntent";

/** egghead_VerificationToken namespaces. Neither ever holds an email.
 * - checkout: identifier `signup-checkout:<identityHmac>`, token = SHA-256 of
 *   the link secret. One link per identity; erasure reads it by primary key. Its
 *   click replaces it with `used:` and the same hash, for two minutes.
 * - sign-in link: identifier `signup-link:<SHA-256 of the link secret>`,
 *   token = the CB user id it signs in. Erasure finds it as a user reference.
 * - send window: identifier `<purpose>:<identityHmac>`, token = "sent", or
 *   "sent-1" to "sent-3" where three are allowed. It limits one kind of mail to
 *   an address (coursebuilder/send-window.ts). Under `signup-form-send` the token is
 *   a SHA-256 made from one press of "Send the link": one while the request is at
 *   work, one once its email has gone.
 * - an old free account (signup/old-account.ts): `old-account-link` isn't a limit but
 *   the emailed link itself, with the SHA-256 of what the link carries as its token. The
 *   link that lifts a block has the same names.
 *   `old-account-send` counts those emails for one address, and `old-account-site` all
 *   of them, "sent-1" to "sent-60", under one fixed HMAC that is no address's.
 */
/** How long a spent link still leads its own click's repeats to the same checkout. */
export const SIGNUP_CLICK_REPEAT_MS = 2 * 60 * 1000;

export const SIGNUP_CHECKOUT_TOKEN_NAMESPACE = "signup-checkout:";
export const SIGNUP_LINK_TOKEN_NAMESPACE = "signup-link:";

/** Unfulfilled intents are deleted this long after they expire. */
export const NATIVE_SIGNUP_RETENTION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** A parked intent expires this long after parking: Support has these days to
 * use the address, then the normal expiry rules null it and delete the row.
 * Erasure still removes it sooner.
 */
export const NATIVE_SIGNUP_PARKED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The checkout token identifier for one identity. Pure string building:
 * the writer validates the HMAC before it stores one.
 */
export function signupCheckoutIdentifier(identityHmac: string): string {
  return `${SIGNUP_CHECKOUT_TOKEN_NAMESPACE}${identityHmac}`;
}

export const SEND_WINDOW_PURPOSES = [
  "team-invite-send",
  "signup-held-send",
  "checkout-link-send",
  "signin-link-send",
  "payment-note-send",
  "signup-form-send",
  "hold-lift-send",
  "old-account-link",
  "old-account-send",
  "old-account-site",
] as const;
export type SendWindowPurpose = (typeof SEND_WINDOW_PURPOSES)[number];
export function sendWindowIdentifier(purpose: SendWindowPurpose, identityHmac: string): string {
  return `${purpose}:${identityHmac}`;
}

const SEND_WINDOW_IDENTIFIER = new RegExp(`^(?:${SEND_WINDOW_PURPOSES.join("|")}):[0-9a-f]{64}$`);
/** Exactly the form sendWindowIdentifier gives a real HMAC. */
export function isSendWindowIdentifier(value: unknown): value is string {
  return typeof value === "string" && SEND_WINDOW_IDENTIFIER.test(value);
}

export const isOldAccountLinkIdentifier = (value: unknown) =>
  typeof value === "string" && /^old-account-link:[0-9a-f]{64}$/.test(value);

/** Anyone can start one by typing an address, so it is never that person's activity. */
export function isSendWindowRow(row: Readonly<Record<string, unknown>>): boolean {
  const { identifier } = row;
  return (
    typeof identifier === "string" &&
    SEND_WINDOW_PURPOSES.some((purpose) => identifier.startsWith(`${purpose}:`))
  );
}

/** Every token identifier an identity's HMAC can be under. Erasure removes them all. */
export function identityTokenIdentifiers(identityHmac: string): string[] {
  return [
    signupCheckoutIdentifier(identityHmac),
    ...SEND_WINDOW_PURPOSES.map((purpose) => sendWindowIdentifier(purpose, identityHmac)),
  ];
}

/** A sign-in link row that signs in exactly this CB user. */
export function isSignupLinkRowFor(
  row: Readonly<Record<string, unknown>>,
  userId: string,
): boolean {
  return (
    typeof row["identifier"] === "string" &&
    row["identifier"].startsWith(SIGNUP_LINK_TOKEN_NAMESPACE) &&
    row["token"] === userId
  );
}
