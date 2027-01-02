import { createHash, randomBytes } from "node:crypto";
import { parseBetaAuthEmail } from "../coursebuilder/beta-auth-email-identity";
import { reserveSend, SendWindowError } from "../coursebuilder/send-window";
import type { AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { SIGNIN_LINK_TTL_MS, signInLinksAvailable } from "../signup/signin-link";
import type { TeamInvitePayload } from "./team-invite-token";
import { teamWritesAllowed } from "./write-policy";
import { withLinkCode } from "../signup/link-code";

/**
 * Invitee sign-in (team seats, slice 4): a first-time invitee has no CB user,
 * and login-only auth creates none. An email-scoped invite can mail its own
 * address a single-use link. The click creates the user and takes the seat in
 * one transaction, then signs them in.
 *
 * egghead_VerificationToken row: identifier
 * `team-invite-link:<sha256(secret, subscriptionId, email)>`, token = the CB
 * subscription id. The 256-bit secret exists only in the invitee's email, so
 * the row cannot be tied to an address without it, and it holds no email or
 * email hash for the erasure pass to find. A click recomputes the identifier
 * from the signed invite token it presents: another address or another
 * invite finds no row, and a used link finds a deleted one.
 */
export const TEAM_INVITE_LINK_NAMESPACE = "team-invite-link:";

/** Default off. Review the paid-seat exception and erasure behaviour first. */
export function teamInviteSignInEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env["EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED"] === "1";
}

/** Where invitee links work: the flag, the login-only canary's link storage
 * (the same predicate native signup links use) and team writes. The request,
 * the invite page and the click all use this one predicate.
 */
export function teamInviteSignInAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  return teamInviteSignInEnabled(env) && signInLinksAvailable() && teamWritesAllowed();
}

/** The invite an invitee link is bound to: email-scoped invites only. */
export type BoundTeamInvite = {
  readonly subscriptionId: string;
  readonly email: string;
  /** The team's invite key when the invite was made. The seat claim compares it. */
  readonly key: string | null;
};

/**
 * The binding a signed invite offers an invitee link, or null. A copy-link
 * invite names no address. An address login-only sign-in would not accept as
 * stored (parseBetaAuthEmail's canonical form) is refused too: its account
 * could take the seat but never sign in. Invite tokens lowercase and trim the
 * address when made, so this only refuses what that schema lets through.
 */
export function emailScopedInvite(payload: TeamInvitePayload): BoundTeamInvite | null {
  if (payload.email === undefined) return null;
  const parsed = parseBetaAuthEmail(payload.email);
  return parsed.success && parsed.data === payload.email
    ? { subscriptionId: payload.subscriptionId, email: payload.email, key: payload.key }
    : null;
}

/** An invitee got no email because its send limit couldn't be saved. */
export const TEAM_INVITE_WINDOW_FAILURE =
  "[team] Invitee send limit could not be saved alert=team-invite-window-failed";

/** One invitee email per address in a short window, whatever team or link. */
export async function reserveTeamInviteSend(
  client: Pick<AuthSqlPool, "execute">,
  email: string,
  now: Date,
) {
  try {
    return await reserveSend(client, "team-invite-send", email, now);
  } catch (error) {
    if (!(error instanceof SendWindowError)) throw error;
    console.error(TEAM_INVITE_WINDOW_FAILURE);
    return false;
  }
}

export function teamInviteLinkIdentifier(secret: string, invite: BoundTeamInvite) {
  const digest = createHash("sha256")
    .update(JSON.stringify([secret, invite.subscriptionId, invite.email]))
    .digest("hex");
  return `${TEAM_INVITE_LINK_NAMESPACE}${digest}`;
}

/** Value-free: never carries an address, token or driver cause. */
export class TeamInviteLinkError extends Error {
  constructor(readonly code: "invalid_input" | "store_failed") {
    super(`Team invite link: ${code}`);
    this.name = "TeamInviteLinkError";
  }
}

/** Store a single-use invitee link through the auth facade's reviewed
 * `createToken` statement. Returns the secret for the URL.
 */
export async function issueTeamInviteLink(
  client: Pick<AuthSqlPool, "execute">,
  input: BoundTeamInvite & { readonly now: Date },
): Promise<string> {
  if (!input.subscriptionId || !input.email) throw new TeamInviteLinkError("invalid_input");
  const secret = randomBytes(32).toString("base64url");
  try {
    await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      teamInviteLinkIdentifier(secret, input),
      input.subscriptionId,
      new Date(input.now.getTime() + SIGNIN_LINK_TTL_MS),
    ]);
  } catch {
    throw new TeamInviteLinkError("store_failed");
  }
  return secret;
}

export function teamInvitePath(inviteToken: string) {
  return `/team/invite/${encodeURIComponent(inviteToken)}`;
}

/** The emailed link: a GET page with a button, so a mail scanner's fetch
 * cannot burn it. The secret rides behind the `#`; the click POSTs both. */
export function teamInviteJoinUrl(origin: string, inviteToken: string, secret: string) {
  return withLinkCode(new URL(`${teamInvitePath(inviteToken)}/join`, origin).href, secret);
}
