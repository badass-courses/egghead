import { getEnv } from "../env";
import { isReadOnlyBeta } from "../runtime";
import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";

/** A server-action refusal must not retain credential-bearing Auth.js causes. */
export class LoginOnlySignInRefused extends Error {
  constructor() {
    super("Login-only sign-in failed");
    this.name = "LoginOnlySignInRefused";
  }
}

/** Default-off production policy; local Docker may exercise the same policy.
 * Beta keeps its own opt-in and behavior, even if this flag is accidentally set.
 * State: standard -- exact opt-in outside beta --> existing-member-only.
 * Missing configuration refuses operations; it never falls back to standard.
 */
export function isLoginOnlyCanary() {
  return !isReadOnlyBeta() && getEnv("EGGHEAD_LOGIN_ONLY_CANARY") === "1";
}

export function isConstrainedAuthEnabled() {
  return isBetaAuthEnabled() || isLoginOnlyCanary();
}

export function requireConstrainedAuth() {
  if (isBetaAuthEnabled()) {
    requireBetaAuthSuppressionKey();
    return;
  }
  if (!isLoginOnlyCanary()) throw new Error("Beta auth writer is disabled");
  if (
    !getEnv("AUTH_SECRET") ||
    !getEnv("AUTH_DATABASE_URL") ||
    !getEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY") ||
    getEnv("SEND_EMAILS")?.trim().toLowerCase() !== "true" ||
    !getEnv("POSTMARK_API_KEY") ||
    !getEnv("POSTMARK_FROM_EMAIL")
  )
    throw new Error("Login-only sign-in configuration is incomplete");
  try {
    const reader = new URL(getEnv("DATABASE_URL") ?? "");
    const writer = new URL(getEnv("AUTH_DATABASE_URL") ?? "");
    if (
      reader.protocol !== "mysql:" ||
      writer.protocol !== "mysql:" ||
      reader.host !== writer.host ||
      reader.pathname !== writer.pathname ||
      !reader.username ||
      !writer.username ||
      reader.username === writer.username
    )
      throw new Error("Invalid auth target");
  } catch {
    throw new Error("Login-only auth requires a separate identity on the content database");
  }
}
