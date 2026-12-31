import { safeCallbackPath } from "../server/auth-callback-path";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { isAuthEnabled } from "../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../coursebuilder/login-only-canary";
import type { AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { SIGNUP_LINK_TOKEN_NAMESPACE } from "./native-signup-identifiers";
import { storedEmailIs } from "./stored-email";

/**
 * Where native-signup sign-in links work: auth on and the login-only canary,
 * whose storage mints the request-phase pair a click needs. The start, the
 * welcome and the click all use this one predicate, so no mode offers a start
 * or sends a link that its own click would refuse. It never depends on
 * EGGHEAD_NATIVE_SIGNUP_ENABLED: pausing new signups must not break a paid
 * buyer's welcome link.
 */
export function signInLinksAvailable() {
  return isAuthEnabled() && isLoginOnlyCanary();
}

/** Exactly "1" brings old free accounts back at sign-in (old-account.ts). Anything else is
 * off: no email, and links already sent stop working. Accounts that came back stay. */
export const oldAccountsBack = () =>
  process.env["EGGHEAD_OLD_ACCOUNTS_BACK"] === "1" && signInLinksAvailable();

/** Exactly "1" also lets somebody back in whose address is blocked because an earlier
 * account of theirs was deleted, once they prove that they read its mail (old-account.ts).
 * Switch it on only after a load of the old accounts that lists them. */
export const blockedPeopleBack = () =>
  process.env["EGGHEAD_BLOCKED_PEOPLE_BACK"] === "1" && oldAccountsBack();

/** A sign-in link is good for one click within this window. */
export const SIGNIN_LINK_TTL_MS = 24 * 60 * 60 * 1000;

const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** Value-free: never carries a user id, email, token or driver cause. */
export class SignInLinkError extends Error {
  constructor(readonly code: "invalid_input" | "store_failed") {
    super(`Sign-in link: ${code}`);
    this.name = "SignInLinkError";
  }
}

/** The stored identifier for a link secret. Only the secret's SHA-256 is
 * stored, so reading the table cannot mint a click.
 */
export function signInLinkIdentifier(secret: string) {
  return `${SIGNUP_LINK_TOKEN_NAMESPACE}${createHash("sha256").update(secret).digest("hex")}`;
}

/** Only an app-relative path survives; Auth.js's redirect callback checks it too. */
export function signInLinkNext(value: unknown) {
  return typeof value === "string" && !/\s/.test(value) ? safeCallbackPath(value) : "/";
}

export function parseSignInLinkSecret(value: unknown): string | null {
  return typeof value === "string" && SECRET.test(value) ? value : null;
}

/**
 * Issue a single-use sign-in link for an existing CB user through the auth
 * facade's reviewed `createToken` statement: identifier
 * `signup-link:<sha256(secret)>`, token = the user id. No email is stored or
 * put in the link. Returns the secret for the URL.
 */
export async function issueSignInLink(
  client: Pick<AuthSqlPool, "execute">,
  input: { readonly userId: string; readonly now: Date },
): Promise<string> {
  if (!input.userId) throw new SignInLinkError("invalid_input");
  const secret = randomBytes(32).toString("base64url");
  try {
    await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      signInLinkIdentifier(secret),
      input.userId,
      new Date(input.now.getTime() + SIGNIN_LINK_TTL_MS),
    ]);
  } catch {
    throw new SignInLinkError("store_failed");
  }
  return secret;
}

const userRows = z.array(z.object({ id: z.string().min(1), email: z.string() }));

/** The CB user who owns exactly this normalised email, through the reviewed
 * `userByEmail` statement. Null when there is none, and when the only match is
 * another address the column's collation folds onto this one (PR 172 H3).
 */
export async function existingUserId(
  client: {
    readonly execute: (sql: string, values: string[]) => Promise<readonly [unknown, unknown]>;
  },
  emailNormalized: string,
): Promise<string | null> {
  try {
    const [rows] = await client.execute(AUTH_QUERY_FINGERPRINTS.userByEmail, [emailNormalized]);
    const users = userRows.parse(rows).filter((user) => storedEmailIs(user.email, emailNormalized));
    return users.length === 1 ? (users[0]?.id ?? null) : null;
  } catch {
    throw new SignInLinkError("store_failed");
  }
}
