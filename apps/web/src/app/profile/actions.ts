"use server";

import { createActionURL } from "@auth/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { isEmailAuthConfigured, isGithubConnectAvailable } from "../../coursebuilder/auth-config";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { sessionToken } from "../../coursebuilder/github-callback";
import { isLoginOnlyCanary } from "../../coursebuilder/login-only-canary";
import { withLoginOnlyRequestPhase } from "../../coursebuilder/login-only-deferred-work";
import { knownErrorCode } from "../../db/known-error-code";
import { profileNameSchema } from "../../profile/contracts";
import { updatePrivateProfileName } from "../../profile/data";
import { disconnectPrivateGithubAccount } from "../../profile/github-disconnect";
import { isReadOnlyBeta } from "../../runtime";
import { signIn, signOut } from "../../server/auth";
import { disconnectMemberGithub } from "../../server/login-only-github";
import { saveMemberName } from "../../server/login-only-profile";
import { getMembershipBillingPortalUrl } from "../../subscriptions/billing";

export type GithubDisconnectActionResult =
  | { status: "disconnected" }
  | { status: "last-sign-in-method" }
  | { status: "missing" }
  | { status: "unauthorized" }
  | { status: "error" };

export async function signOutOfEgghead() {
  await signOut({ redirectTo: "/" });
}

export async function connectGithubAccount() {
  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fprofile");
  if (!isGithubConnectAvailable()) redirect("/profile");

  await signIn("github", { redirectTo: "/profile" });
}

export async function manageMembership() {
  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fprofile");

  const billingPortalUrl = await getMembershipBillingPortalUrl(currentUser.id);
  if (!billingPortalUrl) redirect("/profile?billing=unavailable");

  redirect(billingPortalUrl);
}

/** Stripe's cancel deep link: the regular portal offers no cancel on a past_due plan. */
export async function cancelMembership() {
  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fprofile");

  const billingPortalUrl = await getMembershipBillingPortalUrl(currentUser.id, "cancel");
  if (!billingPortalUrl) redirect("/profile?billing=unavailable");

  redirect(billingPortalUrl);
}

/** True only when the name is stored. */
async function saveName(input: { actorUserId: string; profileUserId: string; name: string }) {
  try {
    if (!isLoginOnlyCanary()) return (await updatePrivateProfileName(input)).updated;
    await withLoginOnlyRequestPhase(async () => saveMemberName(input));
    return true;
  } catch (error) {
    console.error("[profile] Display name was not saved", knownErrorCode(error));
    return false;
  }
}

export async function updateProfileName(formData: FormData) {
  if (isReadOnlyBeta()) redirect("/profile");
  const currentUser = await getCurrentUser();
  if (!currentUser?.id) redirect("/login?callbackUrl=%2Fprofile");

  const parsedName = profileNameSchema.safeParse(formData.get("name"));
  if (!parsedName.success) redirect("/profile?error=invalid-name");

  const saved = await saveName({
    actorUserId: currentUser.id,
    profileUserId: currentUser.id,
    name: parsedName.data,
  });
  if (!saved) redirect("/profile?error=name-not-saved");

  revalidatePath("/profile");
  revalidatePath(`/profile/${encodeURIComponent(currentUser.id)}`);
  redirect("/profile?updated=name");
}

/** The session token `auth()` read for this request: Auth.js picks the cookie by
 * the site's protocol.
 */
async function currentSessionToken() {
  const sent = new Headers(await headers());
  const protocol = sent.get("x-forwarded-proto") ?? "https";
  const site = createActionURL("session", protocol, sent, process.env, {});
  return sessionToken(sent, site.protocol === "https:");
}

export async function disconnectGithubAccount(): Promise<GithubDisconnectActionResult> {
  if (isReadOnlyBeta()) return { status: "unauthorized" };
  const currentUser = await getCurrentUser();
  if (!currentUser?.id) return { status: "unauthorized" };

  try {
    const owner = {
      actorUserId: currentUser.id,
      profileUserId: currentUser.id,
      emailSignInAvailable: isEmailAuthConfigured() && Boolean(currentUser.email?.trim()),
    };
    if (isLoginOnlyCanary()) {
      const token = await currentSessionToken();
      if (!token) return { status: "unauthorized" };
      const result = await withLoginOnlyRequestPhase(async () =>
        disconnectMemberGithub({ ...owner, sessionToken: token }),
      );
      if (result.status === "disconnected") revalidatePath("/profile");
      return result;
    }
    const result = await disconnectPrivateGithubAccount(owner);

    if (result.status === "disconnected") {
      revalidatePath("/profile");
      return result;
    }

    if (result.status === "conflict") return { status: "error" };

    return result;
  } catch {
    return { status: "error" };
  }
}
