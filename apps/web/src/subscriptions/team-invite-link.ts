import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { parseBetaAuthEmail } from "../coursebuilder/beta-auth-email-identity";
import type { AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { requireAuthSecret } from "../coursebuilder/auth-secret";
import { SIGNIN_LINK_TTL_MS, signInLinksAvailable } from "../signup/signin-link";
import type { TeamInvitePayload } from "./team-invite-token";
import { teamWritesAllowed } from "./write-policy";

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
export type BoundTeamInvite = { readonly subscriptionId: string; readonly email: string };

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
    ? { subscriptionId: payload.subscriptionId, email: payload.email }
    : null;
}

/** One invitee email per address in this window, whatever team or link. */
export const TEAM_INVITE_SEND_WINDOW_MS = 5 * 60 * 1000;
const SEND_MARK = "team-invite-send:";
const SEND_TOKEN = "sent";
const markRows = z.array(
  z.object({
    // UTC, as the token reader decodes it (server/login-only-token.ts).
    expires: z
      .string()
      .transform((value) => new Date(`${value.replace(" ", "T")}Z`))
      .pipe(z.date()),
  }),
);

/**
 * The per-address limit for invitee mail. Login-only has no per-address
 * bucket (only the global admission slots, queue and response floor), so a
 * repeated request could otherwise mail one inbox without limit. A marker row
 * in the token table, keyed by an HMAC of the address under the auth secret
 * (no address or reversible hash), holds the window. Returns false when a
 * live marker exists or a concurrent request took it first. Uses only the
 * reviewed token statements.
 *
 * Renewal is atomic per address: an expired marker is removed only by a
 * delete conditioned on `expires <= now`, so a concurrent request can never
 * delete the fresh marker another request just wrote, and the (identifier,
 * token) key lets exactly one insert win. An address's expired marker is
 * cleared on its next request; markers name no address, and the erasure pass
 * can delete `team-invite-send:` rows by recomputing this HMAC.
 */
export async function reserveTeamInviteSend(
  client: Pick<AuthSqlPool, "execute">,
  email: string,
  now: Date,
): Promise<boolean> {
  const identifier = `${SEND_MARK}${createHmac("sha256", requireAuthSecret())
    .update(`team-invite-send\0${email}`)
    .digest("hex")}`;
  const [rows] = await client.execute(
    { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
    [identifier],
  );
  // A marker that cannot be parsed goes to the conditional delete like an
  // expired one. The database compares its expiry: an expired row goes and
  // the send proceeds; an unexpired one stays, the insert below loses on the
  // key, and this request refuses. That's safe: the address waits out at
  // most one window, and no second mail goes out.
  const marks = markRows.safeParse(rows);
  if (marks.success && marks.data.some((mark) => mark.expires.getTime() > now.getTime()))
    return false;
  if (!marks.success || marks.data.length > 0)
    await client.execute(AUTH_QUERY_FINGERPRINTS.deleteExpiredToken, [identifier, SEND_TOKEN, now]);
  try {
    await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      identifier,
      SEND_TOKEN,
      new Date(now.getTime() + TEAM_INVITE_SEND_WINDOW_MS),
    ]);
  } catch {
    // The key is (identifier, token): a concurrent request holds the window.
    return false;
  }
  return true;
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

/**
 * The one origin for an emailed join link and for the join POST's Origin
 * check (Opus r3 nit 1). Auth.js's configured URL when there is one, selected
 * the way Auth.js selects it (`??`, then an empty value falls through), since
 * its callback and session cookie live there; otherwise the site URL, read
 * only then. Both ends call this, so apex against www, or a domain move,
 * can't turn every click into a 403.
 */
export async function teamInviteOrigin(
  siteUrl: () => string | Promise<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  const configured = env["AUTH_URL"] ?? env["NEXTAUTH_URL"];
  return new URL(configured || (await siteUrl())).origin;
}

export function teamInvitePath(inviteToken: string) {
  return `/team/invite/${encodeURIComponent(inviteToken)}`;
}

/** The emailed link: a GET page with a button, so a mail scanner's fetch
 * cannot burn it. The secret rides in the query; the click POSTs both. */
export function teamInviteJoinUrl(origin: string, inviteToken: string, secret: string) {
  const url = new URL(`${teamInvitePath(inviteToken)}/join`, origin);
  url.searchParams.set("t", secret);
  return url.href;
}
