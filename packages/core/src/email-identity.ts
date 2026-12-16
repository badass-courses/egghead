/**
 * Email identity for sign-in, under the CB database's accent-insensitive
 * collation (sec-20261214-057, a duplicate of sec-20261201-001).
 *
 * `egghead_User.email` and `egghead_VerificationToken.identifier` compare under
 * `utf8mb4_0900_ai_ci`, so `jose@exämple.com`, `straße@` and full-width forms
 * equal their plain ASCII twins in SQL. The adapter patch already makes the
 * user lookup exact; this module refuses such addresses before any lookup, and
 * makes the token match exact too. No egghead user has a non-ASCII email.
 */

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * A sign-in email this app accepts: printable ASCII (no spaces, controls or
 * anything above 0x7e), exactly one `@` with a non-empty local part and
 * domain around it, and no punycode (`xn--`) domain label. The builder's egghead sign-in
 * applies the same rule (`sign-in-email-guard.ts`).
 */
export function isSafeSignInEmail(email: unknown): email is string {
  return signInEmailRefusal(email) === null;
}

/** Why a sign-in email is refused. Safe to log: it says nothing about the address. */
export type SignInEmailRefusal = "not_string" | "not_printable_ascii" | "malformed" | "punycode";

/** The rule behind `isSafeSignInEmail`: `null` for a safe address, else why not. */
export function signInEmailRefusal(email: unknown): SignInEmailRefusal | null {
  if (typeof email !== "string") return "not_string";
  const trimmed = email.replace(/^ +| +$/g, "");
  // Empty, spaces, controls and anything above 0x7e all land here.
  if (!PRINTABLE_ASCII.test(trimmed)) return trimmed === "" ? "malformed" : "not_printable_ascii";
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf("@", at + 1) !== -1)
    return "malformed";
  const labels = trimmed
    .slice(at + 1)
    .toLowerCase()
    .split(".");
  return labels.some((label) => label.startsWith("xn--")) ? "punycode" : null;
}

type TokenParams = { identifier: string; token: string };

/**
 * `useVerificationToken` that answers only for a safe identifier, and only
 * with the stored token whose identifier is byte for byte the one in the
 * link. The database's own match is accent-insensitive and `use` deletes
 * what it matches, so `peek` (read only) must first find a stored row with
 * the exact identifier; otherwise nothing is consumed.
 */
export function exactVerificationToken<Token extends { identifier: string }>(
  peek: (params: TokenParams) => Promise<readonly string[]>,
  use: (params: TokenParams) => Promise<Token | null>,
) {
  return async (params: TokenParams): Promise<Token | null> => {
    if (!isSafeSignInEmail(params.identifier)) return null;
    const stored = await peek(params);
    if (!stored.includes(params.identifier)) return null;
    const token = await use(params);
    return token && token.identifier === params.identifier ? token : null;
  };
}
