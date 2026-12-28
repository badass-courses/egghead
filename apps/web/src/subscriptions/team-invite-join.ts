import type { NextRequest } from "next/server";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";
import {
  LoginOnlyRequestInterrupted,
  readLoginOnlyRequest,
} from "../coursebuilder/login-only-request-body";
import { admitLoginOnlyRequest } from "../coursebuilder/login-only-response-floor";
import {
  ConsumedTeamInviteLink,
  mintLoginOnlyTokenForClaimedInvite,
} from "../server/login-only-token";
import { signInHop } from "../signup/signin-hop";
import { parseSignInLinkSecret } from "../signup/signin-link";
import { runtimeSignInOrigin } from "../signup/signin-origin";
import {
  claimTeamInviteSeat,
  runtimeInviteClaimDeps,
  type InviteClaimResult,
} from "./team-invite-claim";
import {
  emailScopedInvite,
  teamInvitePath,
  teamInviteSignInAvailable,
  type BoundTeamInvite,
} from "./team-invite-link";
import { isRailsTeamInviteToken, verifyTeamInviteToken } from "./team-invite-token";

export const TEAM_INVITE_JOIN_FAILURE = "[team] Invitee join failed alert=team-invite-join-failed";

export type TeamInviteJoinDeps = {
  readonly consume: (
    secret: string,
    invite: BoundTeamInvite,
    now: Date,
  ) => Promise<ConsumedTeamInviteLink | null>;
  readonly claim: (invite: BoundTeamInvite) => Promise<InviteClaimResult>;
  readonly mint: (
    consumed: ConsumedTeamInviteLink,
    userId: string,
    now: Date,
  ) => Promise<{ email: string; token: string } | null>;
  /** The real Auth.js GET handler, run in-process on the email callback. */
  readonly authGet: (request: NextRequest) => Promise<Response>;
};

async function runtimeJoinDeps(): Promise<TeamInviteJoinDeps> {
  const { GET } = await import("../server/auth");
  return {
    consume: (secret, invite, now) => ConsumedTeamInviteLink.consume(secret, invite, now),
    claim: (invite) => claimTeamInviteSeat(invite, runtimeInviteClaimDeps()),
    mint: mintLoginOnlyTokenForClaimedInvite,
    authGet: GET,
  };
}

const noStore = (response: Response) => {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const to = (origin: string, path: string) => noStore(Response.redirect(new URL(path, origin), 303));

/** The signed, email-scoped invite a join form presents; nothing else binds. */
function boundInvite(value: unknown): { token: string; invite: BoundTeamInvite } | null {
  if (typeof value !== "string" || isRailsTeamInviteToken(value)) return null;
  const payload = verifyTeamInviteToken(value);
  const invite = payload ? emailScopedInvite(payload) : null;
  return invite ? { token: value, invite } : null;
}

/**
 * POST /team/invite/join: the button on an invitee's emailed link.
 *
 * The first request only sends the browser back here (signInHop). On the second, the
 * link row is burned first, for exactly the signed invite presented with
 * it: another address, a copy-link invite (no address) or a used link finds
 * nothing. The claim then seats the invited address under the team's row
 * lock, creating its account if it has none. Only then is a login-only pair
 * minted, for a user whose stored address is the invite's, and the real
 * Auth.js email callback runs in-process with it (eligibility, session,
 * cookie). A full team or an unavailable one goes back to the invite page
 * with nobody created. Every other failure is the ordinary verification
 * error.
 */
export async function handleTeamInviteJoinPost(
  request: NextRequest,
  deps: () => Promise<TeamInviteJoinDeps> = runtimeJoinDeps,
  signInOrigin: () => Promise<string> = runtimeSignInOrigin,
): Promise<Response> {
  // The origin the emailed link was built on, never the request's own host.
  const origin = await signInOrigin();
  if (!teamInviteSignInAvailable()) return to(origin, "/login");
  if (request.headers.get("origin") !== origin)
    return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  const hop = signInHop(request, "/team/invite/join");
  if (hop) return hop;
  const finish = admitLoginOnlyRequest();
  if (!finish)
    return Response.json(
      { error: "Sign-in unavailable" },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "1" } },
    );
  const failed = () => to(origin, "/login?error=Verification");
  try {
    const form = await (await readLoginOnlyRequest(request)).formData();
    return await withLoginOnlyRequestPhase(async () => {
      const secret = parseSignInLinkSecret(form.get("t"));
      const invites = form.getAll("invite");
      const bound = invites.length === 1 ? boundInvite(invites[0]) : null;
      if (!secret || !bound) return failed();
      const now = new Date();
      const run = await deps();
      const consumed = await run.consume(secret, bound.invite, now);
      if (!consumed) return failed();
      const claimed = await run.claim(consumed.invite);
      const invitePath = teamInvitePath(bound.token);
      if (!("userId" in claimed)) {
        if (claimed.status === "full") return to(origin, `${invitePath}?status=claimed`);
        if (claimed.status === "paused") return to(origin, `${invitePath}?status=paused`);
        if (claimed.status === "not-found") return to(origin, `${invitePath}?error=unavailable`);
        return failed();
      }
      // The seat is committed before the mint. If the mint fails, the invitee
      // keeps the seat and an account under the invited address, so ordinary
      // sign-in at /login reaches it; the invite page then shows the seat taken.
      const minted = await run.mint(consumed, claimed.userId, now);
      if (!minted) return failed();
      const callback = new URL("/api/auth/callback/postmark", origin);
      callback.searchParams.set(
        "callbackUrl",
        new URL(
          claimed.status === "assigned" ? "/profile?team=joined" : "/profile?team=already-member",
          origin,
        ).href,
      );
      callback.searchParams.set("token", minted.token);
      callback.searchParams.set("email", minted.email);
      const { NextRequest: InnerRequest } = await import("next/server");
      const inner = new InnerRequest(callback, {
        headers: { cookie: request.headers.get("cookie") ?? "" },
      });
      return noStore(await run.authGet(inner));
    });
  } catch (error) {
    if (error instanceof LoginOnlyRequestInterrupted)
      return Response.json(
        { error: "Sign-in unavailable" },
        { status: error.status, headers: { "Cache-Control": "no-store" } },
      );
    // Never log the cause: it can carry SQL, a token or an address.
    console.error(TEAM_INVITE_JOIN_FAILURE);
    return failed();
  } finally {
    await finish();
  }
}
