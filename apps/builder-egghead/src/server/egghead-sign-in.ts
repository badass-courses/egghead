import type { Adapter, AdapterUser } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isSafeSignInEmail } from "./sign-in-email-guard";

type LegacyUser = Pick<AdapterUser, "id" | "email"> & { legacyRailsUserId: string | null };

/**
 * Rails role names (rolify, rendered as `roles` by `/api/v1/users/current`)
 * that may create a builder account. Anyone else who signs in with egghead for
 * the first time is refused: the builder is a staff and instructor tool, and
 * without SSO any egghead.io learner could otherwise register.
 */
const ROLES_THAT_MAY_REGISTER = new Set(["instructor", "admin"]);

/** A missing, malformed or role-less profile may not register. */
export function mayRegisterBuilderUser(profile: unknown): boolean {
  if (typeof profile !== "object" || profile === null) return false;
  const roles: unknown = Reflect.get(profile, "roles");
  if (!Array.isArray(roles)) return false;
  return roles.some((role) => typeof role === "string" && ROLES_THAT_MAY_REGISTER.has(role));
}
type SignIn = NonNullable<NonNullable<NextAuthConfig["callbacks"]>["signIn"]>;

/** First links need a stored Rails id AND exact Ruby-normalized email.
 * Auth.js invokes this after trusted OAuth userinfo but before registration.
 * Establishing the proved Account lets registration take its provider-id path
 * with dangerous email linking disabled. Existing Accounts remain authoritative.
 */
export function createEggheadSignIn(input: {
  adapter: Adapter;
  findLegacyUser: (railsId: string) => Promise<LegacyUser | null>;
}): SignIn {
  return async ({ user, profile, account }) => {
    // Keep PR97: refuse every unsafe provided email, not just the preferred one.
    const emails = [profile?.email, user.email].filter((email) => email != null);
    if (!emails.length || !emails.every(isSafeSignInEmail)) return false;
    if (account?.provider !== "egghead" || account.type !== "oauth") return false;
    if (typeof profile?.email !== "string" || typeof user.email !== "string") return false;
    const profileId = profile.id;
    const trustedRailsId =
      typeof profileId === "string"
        ? profileId
        : typeof profileId === "number" && Number.isSafeInteger(profileId) && profileId > 0
          ? String(profileId)
          : null;
    const railsId = account.providerAccountId;
    if (!/^[1-9][0-9]*$/.test(railsId) || trustedRailsId !== railsId) return false;

    const { adapter } = input;
    if (!adapter.getUserByAccount) throw new Error("Required identity storage is unavailable");
    const linked = await adapter.getUserByAccount({
      provider: "egghead",
      providerAccountId: railsId,
    });
    // A trusted provider id already linked to a CB user authenticates that user.
    // A safe Rails email change must not create a new user or require relinking.
    if (linked) return true;

    const email = normalizeSuppressionEmail(profile.email);
    if (email !== normalizeSuppressionEmail(user.email)) return false;
    if (!adapter.getUserByEmail || !adapter.linkAccount)
      throw new Error("Required identity storage is unavailable");
    const legacy = await input.findLegacyUser(railsId);
    const byEmail = await adapter.getUserByEmail(email);
    // A changed-email Rails-id match is NOT a new instructor. Support resolves it.
    // A first sign-in with no builder user registers one: only Rails
    // instructors and admins may (builder protection inventory F2).
    if (!byEmail) return legacy === null && mayRegisterBuilderUser(profile);
    if (!legacy || legacy.id !== byEmail.id || legacy.legacyRailsUserId !== railsId) return false;
    if (
      normalizeSuppressionEmail(byEmail.email) !== email ||
      normalizeSuppressionEmail(legacy.email) !== email
    )
      return false;
    await adapter.linkAccount({ ...account, type: "oauth", userId: legacy.id });
    return true;
  };
}
