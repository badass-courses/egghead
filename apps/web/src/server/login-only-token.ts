import { createHash, randomBytes } from "node:crypto";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { isLoginOnlyDeferredExecution } from "../coursebuilder/login-only-deferred-work";
import { z } from "zod";
import type { VerificationToken } from "@auth/core/adapters";
import { getAuthMysqlPool, type AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { authTransaction } from "../db/auth-transaction";
import { parseBetaAuthEmail } from "../coursebuilder/beta-auth-email-identity";
import { requireAuthSecret } from "../coursebuilder/auth-secret";
import { signInLinkIdentifier } from "../signup/signin-link";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { teamInviteLinkIdentifier, type BoundTeamInvite } from "../subscriptions/team-invite-link";

const tokenRows = z.array(
  z.object({
    identifier: z.string(),
    token: z.string(),
    // Match Drizzle's UTC decoding independently of the process timezone.
    expires: z
      .string()
      .transform((value) => new Date(`${value.replace(" ", "T")}Z`))
      .pipe(z.date()),
  }),
);

/** Not an email: a hash and user id add no new email/PII to the token table. */
function bindingIdentifier(input: { identifier: string; token: string }) {
  return `login-only-user:${createHash("sha256")
    .update(JSON.stringify([input.identifier, input.token]))
    .digest("hex")}`;
}

/** Two existing-table rows, same expiry and prepared INSERT, one atomic write.
 * The ordinary pair is Auth.js's email/hash; its non-email sibling holds the
 * issuing CB user id. No schema change or dependence on app/DB clock agreement.
 */
export async function createLoginOnlyToken(
  token: VerificationToken,
  userId: string,
  client: AuthSqlPool,
) {
  if (!isLoginOnlyDeferredExecution()) throw new Error("Token issuance requires deferred work");
  if (!parseBetaAuthEmail(token.identifier).success || !userId)
    throw new Error("Invalid token binding");
  await authTransaction(async (connection) => {
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      token.identifier,
      token.token,
      token.expires,
    ]);
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      bindingIdentifier(token),
      userId,
      token.expires,
    ]);
  }, client);
  return token;
}

/** Burn the exact pair and its binding atomically BEFORE current eligibility.
 * Concurrent readers may see the row, but only the successful DELETE wins.
 * Legacy/unbound tokens are consumed and refused. The published adapter's
 * repeated-click policy is unchanged outside the login-only canary.
 */
export async function consumeLoginOnlyToken(input: {
  identifier: string;
  token: string;
}): Promise<(VerificationToken & { userId: string }) | null> {
  const email = parseBetaAuthEmail(input.identifier);
  // A binding row is never a sign-in token, even at the direct adapter seam.
  if (!email.success || email.data !== input.identifier) return null;
  return authTransaction(async (connection) => {
    const [rows] = await connection.execute(
      { sql: AUTH_QUERY_FINGERPRINTS.tokenByPair, dateStrings: true },
      [input.identifier, input.token],
    );
    const token = tokenRows.parse(rows)[0];
    if (!token || token.identifier !== input.identifier || token.token !== input.token) return null;
    const [result] = await connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
      input.identifier,
      input.token,
    ]);
    if (z.object({ affectedRows: z.number() }).parse(result).affectedRows !== 1) return null;
    const identifier = bindingIdentifier(input);
    const [bindings] = await connection.execute(
      { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
      [identifier],
    );
    const bound = tokenRows.parse(bindings);
    await mapInOrder(bound, (binding) =>
      connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [identifier, binding.token]),
    );
    const binding = bound.length === 1 ? bound[0] : undefined;
    return binding?.identifier === identifier && binding.token
      ? { ...token, userId: binding.token }
      : null;
  }, getAuthMysqlPool("request"));
}

/** How long the in-process pair minted from a consumed link lives. The
 * callback runs immediately, so a leftover row is only ever an unused one.
 */
export const CONSUMED_LINK_TOKEN_TTL_MS = 5 * 60 * 1000;

const linkUserRows = z.array(z.object({ id: z.string().min(1), email: z.string() }));

/** Unexported: the constructor refuses any caller that does not hold it, so
 * `Reflect.construct` or a subclass cannot make an instance at runtime.
 */
const CONSUMED: unique symbol = Symbol("ConsumedSignupLink");

/**
 * A native-signup sign-in link (`signup-link:<sha256(secret)>`, token = CB
 * user id) whose row this request deleted with affectedRows = 1. Only
 * `consume` can construct one (the constructor needs a module-private
 * symbol), and the minting path accepts each instance once. The user id is a
 * private field behind a getter and the instance is frozen, so a consumed link
 * cannot be retargeted before minting. Nothing else may reach the
 * request-phase mint.
 */
export class ConsumedSignupLink {
  static readonly #unminted = new WeakSet<ConsumedSignupLink>();
  // A private instance field makes the type nominal: no object literal or
  // copy is assignable, and `#consumed in value` is the runtime brand check.
  readonly #consumed = true;
  readonly #userId: string;

  private constructor(key: typeof CONSUMED, userId: string) {
    if (key !== CONSUMED || !userId) throw new Error("Sign-in link was not consumed");
    this.#userId = userId;
    ConsumedSignupLink.#unminted.add(this);
    Object.freeze(this);
  }

  get userId() {
    return this.#userId;
  }

  /** Burn the link before anything else. Expired, unknown and ambiguous
   * links are burned (when present) and refused.
   */
  static async consume(secret: string, now: Date): Promise<ConsumedSignupLink | null> {
    const userId = await burnLink(signInLinkIdentifier(secret), now);
    return userId ? new ConsumedSignupLink(CONSUMED, userId) : null;
  }

  /** Mint the ordinary login-only pair and its user binding for the link's
   * user, in the request phase. Returns the email and raw token for an
   * in-process Auth.js callback, which then applies the real eligibility,
   * session and cookie policy. Throws for a forged or already-used value.
   */
  static async mint(consumed: ConsumedSignupLink, now: Date) {
    if (
      !(#consumed in consumed) ||
      !consumed.#consumed ||
      !ConsumedSignupLink.#unminted.delete(consumed)
    )
      throw new Error("Sign-in link was not consumed");
    // The private field, never the getter: only consume can have set it.
    return mintPairFor(consumed.#userId, now, null);
  }
}

/** Burn every row for this identifier before anything else. Returns the
 * stored token only for exactly one unexpired row this request deleted:
 * expired, unknown and ambiguous links are burned (when present) and refused.
 */
async function burnLink(identifier: string, now: Date): Promise<string | null> {
  return authTransaction(async (connection) => {
    const [rows] = await connection.execute(
      { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
      [identifier],
    );
    const found = tokenRows.parse(rows);
    const burned = await mapInOrder(found, async (row) => {
      const [result] = await connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
        identifier,
        row.token,
      ]);
      return z.object({ affectedRows: z.number() }).parse(result).affectedRows;
    });
    const [only] = found;
    return found.length === 1 &&
      only &&
      burned[0] === 1 &&
      only.identifier === identifier &&
      only.expires.getTime() > now.getTime()
      ? only.token
      : null;
  }, getAuthMysqlPool("request"));
}

/** Mint the ordinary login-only pair and its user binding for one user, in
 * the request phase. With `expectedEmail`, the user's stored address must be
 * exactly it. Returns null for a missing, unparseable or sentinel user, and
 * (as for every login-only link) for a stored address not already canonical.
 */
async function mintPairFor(userId: string, now: Date, expectedEmail: string | null) {
  const client = getAuthMysqlPool("request");
  const [rows] = await client.execute(AUTH_QUERY_FINGERPRINTS.userById, [userId]);
  const users = linkUserRows.parse(rows).filter((user) => user.id === userId);
  const email = users.length === 1 ? parseBetaAuthEmail(users[0]?.email ?? "") : null;
  if (!email?.success || email.data !== users[0]?.email) return null;
  if (expectedEmail !== null && email.data !== expectedEmail) return null;
  // The erasure sentinel is never a login target, by its id or its address.
  // Auth.js storage does not check it, so the link path refuses it here.
  if (isErasureSentinelUser({ id: userId, email: email.data })) return null;
  const raw = randomBytes(32).toString("hex");
  const token: VerificationToken = {
    identifier: email.data,
    // Auth.js's own hash for an email token: sha256(token + secret).
    token: createHash("sha256").update(`${raw}${requireAuthSecret()}`).digest("hex"),
    expires: new Date(now.getTime() + CONSUMED_LINK_TOKEN_TTL_MS),
  };
  await authTransaction(async (connection) => {
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      token.identifier,
      token.token,
      token.expires,
    ]);
    await connection.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      bindingIdentifier(token),
      userId,
      token.expires,
    ]);
  }, client);
  return { email: email.data, token: raw };
}

/** One emailed link that brings an old free account back (signup/old-account.ts). */
export type OldAccountLink = { readonly identifier: string; readonly token: string };

async function goodOldAccountLink(
  client: Pick<AuthSqlPool, "execute">,
  link: OldAccountLink,
  now: Date,
) {
  const [rows] = await client.execute(
    { sql: AUTH_QUERY_FINGERPRINTS.tokenByPair, dateStrings: true },
    [link.identifier, link.token],
  );
  const [row] = tokenRows.parse(rows);
  return (
    row?.identifier === link.identifier &&
    row.token === link.token &&
    row.expires.getTime() > now.getTime()
  );
}

/** Whether that link still works. Reads only: its account is made before it's used up, so
 * that a failure on the way doesn't cost anybody their link. */
export function oldAccountLinkWorks(link: OldAccountLink, now: Date) {
  return goodOldAccountLink(getAuthMysqlPool("request"), link, now);
}

/** Use that link up, and mint for the account at its address. Of two presses at once only
 * one deletes the row, and the other gets null. */
export async function mintLoginOnlyTokenForOldAccount(
  link: OldAccountLink,
  user: { readonly id: string; readonly email: string },
  now: Date,
) {
  const burned = await authTransaction(async (connection) => {
    if (!(await goodOldAccountLink(connection, link, now))) return false;
    const [result] = await connection.execute(AUTH_QUERY_FINGERPRINTS.deleteToken, [
      link.identifier,
      link.token,
    ]);
    return z.object({ affectedRows: z.number() }).parse(result).affectedRows === 1;
  }, getAuthMysqlPool("request"));
  return burned ? mintPairFor(user.id, now, user.email) : null;
}

const CONSUMED_INVITE: unique symbol = Symbol("ConsumedTeamInviteLink");

/**
 * An invitee link (`team-invite-link:<digest>`, token = the subscription id)
 * whose row this request deleted, for exactly the signed invite it was
 * presented with. It names an invite, not a user: the click claims the seat
 * (creating the user if needed), then mints once for a user whose stored
 * address is the invite's. Same brand and single-mint rules as
 * ConsumedSignupLink.
 */
export class ConsumedTeamInviteLink {
  static readonly #unminted = new WeakSet<ConsumedTeamInviteLink>();
  readonly #consumed = true;
  readonly #invite: BoundTeamInvite;

  private constructor(key: typeof CONSUMED_INVITE, invite: BoundTeamInvite) {
    if (key !== CONSUMED_INVITE || !invite.subscriptionId || !invite.email)
      throw new Error("Invite link was not consumed");
    this.#invite = Object.freeze({
      subscriptionId: invite.subscriptionId,
      email: invite.email,
      key: invite.key,
    });
    ConsumedTeamInviteLink.#unminted.add(this);
    Object.freeze(this);
  }

  get invite(): BoundTeamInvite {
    return this.#invite;
  }

  static async consume(
    secret: string,
    invite: BoundTeamInvite,
    now: Date,
  ): Promise<ConsumedTeamInviteLink | null> {
    const stored = await burnLink(teamInviteLinkIdentifier(secret, invite), now);
    return stored !== null && stored === invite.subscriptionId
      ? new ConsumedTeamInviteLink(CONSUMED_INVITE, invite)
      : null;
  }

  /** Mint once, and only for a user whose stored address is the invite's. */
  static async mint(consumed: ConsumedTeamInviteLink, userId: string, now: Date) {
    if (
      !(#consumed in consumed) ||
      !consumed.#consumed ||
      !ConsumedTeamInviteLink.#unminted.delete(consumed)
    )
      throw new Error("Invite link was not consumed");
    return mintPairFor(userId, now, consumed.#invite.email);
  }
}

/** The one request-phase exemption to deferred-only token issuance. */
export function mintLoginOnlyTokenForConsumedLink(consumed: ConsumedSignupLink, now: Date) {
  return ConsumedSignupLink.mint(consumed, now);
}

/** The invitee counterpart: mint for the user this invite's claim seated. */
export function mintLoginOnlyTokenForClaimedInvite(
  consumed: ConsumedTeamInviteLink,
  userId: string,
  now: Date,
) {
  return ConsumedTeamInviteLink.mint(consumed, userId, now);
}
