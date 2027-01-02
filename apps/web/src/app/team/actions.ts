"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { getCurrentUser } from "../../coursebuilder/current-user";
import {
  type OutboundEmail,
  sendAccountEmail,
  sendEmail,
} from "../../coursebuilder/email-delivery";
import { getSiteUrl } from "../../coursebuilder/stripe-provider";
import { getEnv } from "../../env";
import { mysqlSignupRouteReaders } from "../../signup/signup-route";
import { getMembershipSqlClient } from "../../subscriptions/database";
import { getSubscriptionStore } from "../../subscriptions/store";
import {
  verifyTeamRevision,
  refreshTeamBilling,
  teamPortal,
} from "../../subscriptions/team-portal";
import {
  getOwnedTeamSubscription,
  getTeamInviteDetails,
  grantTeamSubscriptionSeat,
  removeTeamSubscriptionSeat,
} from "../../subscriptions/team";
import {
  createTeamInviteToken,
  isRailsTeamInviteToken,
  teamInviteMatchesEmail,
  verifyTeamInviteToken,
} from "../../subscriptions/team-invite-token";
import { emailScopedInvite, teamInviteSignInAvailable } from "../../subscriptions/team-invite-link";
import { TEAM_OWNER_SEES } from "../../subscriptions/team-owner-sees";
import { runtimeSignInOrigin } from "../../signup/signin-origin";
import {
  deferTeamInviteSignIn,
  runtimeTeamInviteSignInDeps,
} from "../../subscriptions/team-invite-signin";
import { assertTeamWritesAllowed } from "../../subscriptions/write-policy";

const subscriptionIdSchema = z.string().min(1).max(191);
const userIdSchema = z.string().min(1).max(255);
const inviteEmailSchema = z
  .string()
  .trim()
  .email()
  .max(255)
  .transform((email) => email.toLowerCase());

function refreshTeamPages() {
  revalidatePath("/profile");
  revalidatePath("/team");
  revalidatePath("/thanks/subscription");
}

function teamActionError(status: "already-assigned" | "full" | "not-found") {
  if (status === "already-assigned") return "already-assigned";
  if (status === "full") return "team-full";
  return "team-unavailable";
}

function teamInvitePath(token: string) {
  return `/team/invite/${encodeURIComponent(token)}`;
}

export async function acceptTeamInvite(formData: FormData) {
  assertTeamWritesAllowed();

  const token = formData.get("token");
  if (typeof token !== "string") redirect("/team");

  const invitePath = teamInvitePath(token);
  const payload = verifyTeamInviteToken(token);
  if (!payload) redirect("/team");

  const currentUser = await getCurrentUser();
  if (!currentUser?.id) {
    const loginParams = new URLSearchParams({ callbackUrl: invitePath });
    redirect(`/login?${loginParams.toString()}`);
  }

  if (!teamInviteMatchesEmail(payload, currentUser.email ?? "")) {
    redirect(`${invitePath}?error=email-mismatch`);
  }

  const inviteDetails = await getTeamInviteDetails(payload.subscriptionId);
  if (!inviteDetails || inviteDetails.inviteState === "closed")
    redirect(`${invitePath}?error=unavailable`);
  // Same availability rule as the seat writer: a paused team says so; a full one is claimed.
  if (inviteDetails.inviteState === "paused") redirect(`${invitePath}?status=paused`);
  if (inviteDetails.inviteState === "full") redirect(`${invitePath}?status=claimed`);

  const result = await grantTeamSubscriptionSeat({
    ownerId: inviteDetails.ownerId,
    seatUserId: currentUser.id,
    subscriptionId: payload.subscriptionId,
  });

  if (result.status === "already-assigned") redirect("/profile?team=already-member");
  if (result.status === "full") redirect(`${invitePath}?status=claimed`);
  if (result.status === "not-found") redirect(`${invitePath}?error=unavailable`);

  refreshTeamPages();
  redirect("/profile?team=joined");
}

/**
 * Invitee sign-in (team seats slice 4): a signed-out visitor on an
 * email-scoped invite asks for a link to the invited address. Nothing here
 * depends on who that address belongs to: every accepted request gets the same
 * "check your email" redirect, and the deferred planner decides whether a
 * sign-in link, a join link or nothing at all goes out. A copy-link invite
 * names no address, so it can only be accepted by signing in.
 */
export async function requestTeamInviteSignIn(formData: FormData) {
  assertTeamWritesAllowed();
  const token = formData.get("token");
  if (typeof token !== "string" || isRailsTeamInviteToken(token)) redirect("/team");
  const payload = verifyTeamInviteToken(token);
  if (!payload) redirect("/team");
  const invitePath = teamInvitePath(token);
  if (!teamInviteSignInAvailable()) redirect(invitePath);
  const invite = emailScopedInvite(payload);
  if (!invite) redirect(`${invitePath}?error=email-invite-only`);
  if ((await getCurrentUser())?.id) redirect(invitePath);
  const accepted = await deferTeamInviteSignIn(
    { inviteToken: token, invite, origin: await runtimeSignInOrigin() },
    runtimeTeamInviteSignInDeps,
  );
  if (accepted === "busy") redirect(`${invitePath}?error=busy`);
  redirect(`${invitePath}?status=check-email`);
}

export async function claimTeamSeat(formData: FormData) {
  assertTeamWritesAllowed();

  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fteam");

  const subscriptionId = subscriptionIdSchema.safeParse(formData.get("subscriptionId"));
  if (!subscriptionId.success) redirect("/team?error=team-unavailable");

  const result = await grantTeamSubscriptionSeat({
    ownerId: currentUser.id,
    seatUserId: currentUser.id,
    subscriptionId: subscriptionId.data,
  });
  if (result.status !== "assigned") {
    redirect(`/team?error=${teamActionError(result.status)}`);
  }

  refreshTeamPages();
  redirect("/team?notice=seat-claimed");
}

/** A lifted address gets its invitation only for an account it has here. Nobody else on the
 * block list gets one, and the owner reads "sent" all the same. If the mail service or the
 * look for the account fails, they read that it couldn't be sent. */
async function sendInvitation(email: OutboundEmail) {
  const options = { apiKey: getEnv("POSTMARK_API_KEY") };
  const { status } = await sendEmail(email, options);
  if (status !== "erased") return;
  if (await mysqlSignupRouteReaders(getMembershipSqlClient()).cbUserExists(email.to))
    await sendAccountEmail(email, options);
}

export async function inviteTeamMember(formData: FormData) {
  assertTeamWritesAllowed();

  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fteam");

  const subscriptionId = subscriptionIdSchema.safeParse(formData.get("subscriptionId"));
  const email = inviteEmailSchema.safeParse(formData.get("email"));
  if (!subscriptionId.success || !email.success) redirect("/team?error=invalid-invite");

  // Check the team named in the form, so an owner of several teams can invite to any of them.
  const inviteDetails = await getTeamInviteDetails(subscriptionId.data);
  if (
    !inviteDetails ||
    inviteDetails.ownerId !== currentUser.id ||
    inviteDetails.inviteState === "closed" ||
    inviteDetails.inviteState === "paused"
  )
    redirect("/team?error=team-unavailable");
  if (inviteDetails.inviteState === "full") redirect("/team?error=team-full");
  // Invites change who holds a seat, so they follow the same ownership seam as writes.
  if (!(await getSubscriptionStore().owns({ subscriptionId: subscriptionId.data })))
    redirect("/team?error=team-unavailable");

  const token = createTeamInviteToken(subscriptionId.data, email.data);
  const inviteUrl = new URL(`/team/invite/${token}`, getSiteUrl()).toString();

  try {
    await sendInvitation({
      from: getEnv("POSTMARK_FROM_EMAIL") ?? "egghead development <no-reply@egghead.local>",
      to: email.data,
      subject: "Join your egghead team",
      text: `You've been invited to an egghead team membership. ${TEAM_OWNER_SEES} Sign in with this email address and accept your seat: ${inviteUrl}`,
      html: `<p>You've been invited to an egghead team membership.</p><p>${TEAM_OWNER_SEES}</p><p><a href="${inviteUrl}">Accept your team seat</a></p><p>Sign in with the email address that received this invitation.</p>`,
    });
  } catch {
    redirect("/team?error=invite-email-failed");
  }

  redirect("/team?notice=invite-sent");
}

export async function removeTeamMember(formData: FormData) {
  assertTeamWritesAllowed();

  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fteam");

  const subscriptionId = subscriptionIdSchema.safeParse(formData.get("subscriptionId"));
  const userId = userIdSchema.safeParse(formData.get("userId"));
  if (!subscriptionId.success || !userId.success) redirect("/team?error=team-unavailable");

  const result = await removeTeamSubscriptionSeat({
    ownerId: currentUser.id,
    subscriptionId: subscriptionId.data,
    userId: userId.data,
  });
  if (result.status !== "removed") redirect("/team?error=team-unavailable");

  refreshTeamPages();
  redirect("/team?notice=seat-removed");
}

export async function prepareTeamSeatReduction(formData: FormData) {
  assertTeamWritesAllowed();
  const user = await getCurrentUser();
  if (!user?.id) redirect("/login?callbackUrl=%2Fteam");
  const selection = z
    .object({
      subscriptionId: subscriptionIdSchema,
      version: z.string().length(64),
      retainedUserIds: z.array(userIdSchema).max(100),
    })
    .safeParse({
      subscriptionId: formData.get("subscriptionId"),
      version: formData.get("version"),
      retainedUserIds: formData.getAll("retainedUserIds"),
    });
  if (!selection.success) redirect("/team?error=invalid-selection");
  const team = await getOwnedTeamSubscription(user.id);
  if (
    !team ||
    team.id !== selection.data.subscriptionId ||
    team.version !== selection.data.version ||
    !team.capacityReviewRequired ||
    team.members.length !== team.usedSeats
  )
    redirect("/team?error=invalid-selection");
  if (team.signedTestTeam && !(await refreshTeamBilling(team)))
    redirect("/team?billing=return&error=invalid-selection");
  const result = await getSubscriptionStore().prepareReduction({
    seats: team.totalSeats,
    ...selection.data,
    ownerId: user.id,
  });
  if (result.status !== "prepared") redirect("/team?error=invalid-selection");
  refreshTeamPages();
  redirect("/team?notice=access-confirmed");
}

export async function manageTeamSubscription(formData: FormData) {
  assertTeamWritesAllowed();
  const user = await getCurrentUser();
  if (!user?.id) redirect("/login?callbackUrl=%2Fteam");
  const team = await getOwnedTeamSubscription(user.id);
  if (!team || team.id !== formData.get("subscriptionId")) redirect("/team?error=team-unavailable");
  const url = await teamPortal(team, true);
  if (typeof url !== "string") redirect("/team?error=team-unavailable");
  redirect(url);
}

export async function restoreTeamMember(form: FormData) {
  assertTeamWritesAllowed();
  const owner = await getCurrentUser();
  if (!owner?.id) redirect("/login?callbackUrl=%2Fteam");
  const team = await getOwnedTeamSubscription(owner.id);
  const former = team?.former?.find((member) => String(member.id) === form.get("historyId"));
  if (!team || team.id !== form.get("subscriptionId") || !former)
    redirect("/team?error=team-unavailable");
  const revision = await verifyTeamRevision(team);
  if (!revision) redirect("/team?error=team-unavailable");
  const result = await getSubscriptionStore().restoreSeat({
    ownerId: owner.id,
    subscriptionId: team.id,
    userId: former.userId,
    historyId: former.id,
    revision,
  });
  if (result.status !== "assigned")
    redirect(result.status === "full" ? "/team?error=team-full" : "/team?error=team-unavailable");
  refreshTeamPages();
  redirect("/team?notice=restored");
}
