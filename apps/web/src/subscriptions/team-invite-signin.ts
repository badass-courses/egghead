import { admitLoginOnlyRequest } from "../coursebuilder/login-only-response-floor";
import {
  deferLoginOnlyDelivery,
  deferLoginOnlyToken,
  withLoginOnlyDeferredWork,
} from "../coursebuilder/login-only-deferred-work";
import { sendAccountEmail, sendEmail } from "../coursebuilder/email-delivery";
import { logEmailFailureCause } from "../coursebuilder/email-failure";
import { emailLimit, type HoldLift } from "../coursebuilder/send-window";
import { getAuthMysqlPool } from "../db/auth-database";
import { getEnv } from "../env";
import { existingUserId, issueSignInLink } from "../signup/signin-link";
import {
  signupEmail,
  type TeamInviteEmailKind,
  type TeamInviteNoteKind,
} from "../signup/signup-emails";
import type { RailsRouteReason, SignupRoute } from "../signup/signup-route";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
  routeOrOldPlanUnread,
} from "../signup/signup-route";
import { getMembershipSqlClient } from "./database";
import type { InviteSeatState } from "./lifecycle";
import { getSubscriptionStore } from "./store";
import { getTeamInviteDetails, getTeamMembershipForUser } from "./team";
import {
  issueTeamInviteLink,
  reserveTeamInviteSend,
  teamInviteJoinUrl,
  teamInvitePath,
  type BoundTeamInvite,
} from "./team-invite-link";
import { withLinkCode } from "../signup/link-code";

// Every alarm line ends in `alert=<code>`, so one log monitor covers them all.
// Value-free: no address, token or cause. The reason is a fixed route code.
export const TEAM_INVITE_SIGNIN_FAILURE =
  "[team] Invitee sign-in request failed alert=team-invite-signin-failed";
export const TEAM_INVITE_EMAIL_FAILURE =
  "[team] Invitee sign-in email failed alert=team-invite-email-failed";
export const TEAM_INVITE_HELD = "[team] Invitee sign-in held for Support alert=team-invite-held";

export type TeamInviteSignInPlan =
  | { readonly kind: TeamInviteEmailKind; readonly url: string }
  /** No link and no token: this invitee can't be seated. */
  | { readonly kind: TeamInviteNoteKind };

export type TeamInviteSignInDeps = {
  /** The team's seat state and invite key now, null when it's gone or not CourseBuilder's. */
  readonly team: (
    subscriptionId: string,
  ) => Promise<{ readonly inviteState: InviteSeatState; readonly inviteKey: string | null } | null>;
  /** The identity route for the invited address. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  readonly existingUserId: (emailNormalized: string) => Promise<string | null>;
  /** This user already holds a seat on this team: the invite was accepted. */
  readonly holdsSeat: (userId: string, subscriptionId: string) => Promise<boolean>;
  readonly issueSignInLink: (input: {
    readonly userId: string;
    readonly now: Date;
  }) => Promise<string>;
  readonly issueInviteLink: (input: BoundTeamInvite & { readonly now: Date }) => Promise<string>;
  /** Take this address's send window; false when it was already taken. */
  readonly reserveSend: (email: string, now: Date) => Promise<boolean>;
  /** Today's one lift of Postmark's hold on this address. */
  readonly liftHold: HoldLift;
  readonly now: () => Date;
};

/** The note for an invitee we can't place. A new route reason has to choose one. */
const NOTES: Record<Exclude<RailsRouteReason, "suppressed">, TeamInviteNoteKind> = {
  // Ours: these pass on their own or once we fix something.
  index_unavailable: "team_invite_unavailable",
  old_plan_unread: "team_invite_unavailable",
  flag_off: "team_invite_unavailable",
  // Their address: it can only work with another one, or with Support's help.
  live_rails_subscription: "team_invite_help",
  rails_id_already_linked: "team_invite_help",
  ambiguous_index: "team_invite_help",
  former_address: "team_invite_help",
};

/** Where an existing account's sign-in link lands: back on its invite. */
function signInUrl(origin: string, secret: string, inviteToken: string) {
  const url = new URL("/signin/link", origin);
  url.searchParams.set("next", teamInvitePath(inviteToken));
  return withLinkCode(url.href, secret);
}

/**
 * Off the request path: choose the one email an email-scoped invite gets, or
 * none. The browser already has its neutral response, so a tombstone, a gone
 * seat, an accepted invite and a sent link look the same from outside.
 *
 * - The seat must still be open on a CourseBuilder-owned team, and the invite current.
 * - A tombstone sends nothing and is silent. Any other Rails route logs a
 *   fixed line for Support and gets a short note with Support's address: ask
 *   for another address, or try again later when the cause is ours. The note
 *   never says why, and it shares the address's send window.
 * - Someone who already holds this seat gets nothing, whatever their route. The
 *   route is decided before anyone looks for an account here.
 * - Any other existing account gets an ordinary single-use sign-in link back to
 *   the invite.
 * - A first-time invitee gets a single-use link bound to this invite.
 * - If the block list, the account or an address change can't be read, nothing is
 *   sent, on purpose: we can't tell whether mail is allowed, or which one is right.
 *   The failure alert fires.
 */
export async function planTeamInviteSignIn(
  input: {
    readonly inviteToken: string;
    readonly invite: BoundTeamInvite;
    readonly origin: string;
  },
  deps: TeamInviteSignInDeps,
): Promise<TeamInviteSignInPlan | null> {
  const team = await deps.team(input.invite.subscriptionId);
  if (team?.inviteState !== "open" || team.inviteKey !== input.invite.key) return null;
  const route = await deps.route(input.invite.email);
  const now = deps.now();
  const seated = async (userId: string | null) =>
    userId !== null && (await deps.holdsSeat(userId, input.invite.subscriptionId));
  if (route.kind === "rails") {
    if (route.reason === "suppressed") return null;
    if (await seated(await deps.existingUserId(input.invite.email))) return null;
    console.warn(TEAM_INVITE_HELD, { reason: route.reason });
    if (!(await deps.reserveSend(input.invite.email, now))) return null;
    return { kind: NOTES[route.reason] };
  }
  if (route.kind === "existing_cb_account") {
    const userId = await deps.existingUserId(input.invite.email);
    if (!userId || (await seated(userId))) return null;
    if (!(await deps.reserveSend(input.invite.email, now))) return null;
    const secret = await deps.issueSignInLink({ userId, now });
    return { kind: "team_invite_sign_in", url: signInUrl(input.origin, secret, input.inviteToken) };
  }
  if (!(await deps.reserveSend(input.invite.email, now))) return null;
  const secret = await deps.issueInviteLink({ ...input.invite, now });
  return {
    kind: "team_invite_join",
    url: teamInviteJoinUrl(input.origin, input.inviteToken, secret),
  };
}

export type TeamInviteSignInSend = (
  plan: TeamInviteSignInPlan,
  to: string,
  liftHold: HoldLift,
) => Promise<void>;

/** Postmark through the shared delivery path, which re-checks suppression. All but the first
 * link for somebody new also reach a lifted address: its route finds the account first, or
 * there is no email. */
export const sendTeamInviteSignInEmail: TeamInviteSignInSend = async (plan, to, liftHold) => {
  const from = getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>";
  const send = plan.kind === "team_invite_join" ? sendEmail : sendAccountEmail;
  await send(signupEmail({ ...plan, to, from }), {
    apiKey: getEnv("POSTMARK_API_KEY"),
    // They pressed the invitation's button for a link. The notes aren't one.
    liftHold: "url" in plan ? liftHold : undefined,
  });
};

/**
 * The existing login-only limits: an admission slot (50 held per instance)
 * taken before any identity work, and the response floor, released only after
 * the bucket wait. Planning and delivery run in the bounded deferred pipeline
 * after the response, so every accepted request returns the same way in about
 * the same time. Returns "busy" when no slot is free; nothing is read or sent.
 */
export async function deferTeamInviteSignIn(
  input: {
    readonly inviteToken: string;
    readonly invite: BoundTeamInvite;
    readonly origin: string;
  },
  deps: () => TeamInviteSignInDeps,
  send: TeamInviteSignInSend = sendTeamInviteSignInEmail,
): Promise<"accepted" | "busy"> {
  const finish = admitLoginOnlyRequest();
  if (!finish) return "busy";
  // The slot is released even if deferred scheduling itself throws.
  try {
    await withLoginOnlyDeferredWork(async () => {
      let planned: TeamInviteSignInPlan | null = null;
      let own: TeamInviteSignInDeps | undefined;
      deferLoginOnlyToken(async () => {
        try {
          own = deps();
          planned = await planTeamInviteSignIn(input, own);
        } catch {
          console.error(TEAM_INVITE_SIGNIN_FAILURE);
          return false;
        }
        return planned !== null;
      });
      deferLoginOnlyDelivery(async () => {
        if (!planned || !own) return;
        try {
          await send(planned, input.invite.email, own.liftHold);
        } catch (error) {
          logEmailFailureCause(error);
          console.error(TEAM_INVITE_EMAIL_FAILURE);
        }
      });
    });
  } finally {
    await finish();
  }
  return "accepted";
}

const auth = () => getAuthMysqlPool("deferred-token");

/** Production dependencies. Call only inside deferred work. */
export function runtimeTeamInviteSignInDeps(): TeamInviteSignInDeps {
  const sql = getMembershipSqlClient();
  return {
    team: async (subscriptionId) => {
      const details = await getTeamInviteDetails(subscriptionId);
      if (!details) return null;
      // Invites change who holds a seat, so they follow the same ownership seam as writes.
      return (await getSubscriptionStore().owns({ subscriptionId })) ? details : null;
    },
    route: (emailNormalized) =>
      routeOrOldPlanUnread(() =>
        resolvePaidSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
      ),
    existingUserId: (emailNormalized) => existingUserId(auth(), emailNormalized),
    holdsSeat: async (userId, subscriptionId) =>
      (await getTeamMembershipForUser(userId))?.subscriptionId === subscriptionId,
    issueSignInLink: (input) => issueSignInLink(auth(), input),
    issueInviteLink: (input) => issueTeamInviteLink(auth(), input),
    reserveSend: (email, now) => reserveTeamInviteSend(auth(), email, now),
    liftHold: async (email) => emailLimit(auth()).liftHold(email),
    now: () => new Date(),
  };
}
