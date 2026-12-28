import { sameMysqlTarget } from "../db/mysql-target";
import { loginOnlyRequested } from "../membership-host";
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

/** The production apex always uses the existing-member policy. Elsewhere
 * it requires the pilot flag. Beta keeps its own opt-in and behavior.
 * Missing configuration refuses operations; it never falls back to standard.
 */
export function isLoginOnlyCanary() {
  return !isReadOnlyBeta() && loginOnlyRequested(process.env);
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
  ) {
    // Auth.js and server actions log this error without alert=, so say it once
    // here for the log monitor. Fixed text: no setting name, no value.
    console.error(
      "[auth] Login-only sign-in configuration is incomplete alert=login-only-config-incomplete",
    );
    throw new Error("Login-only sign-in configuration is incomplete");
  }
  try {
    const reader = new URL(getEnv("DATABASE_URL") ?? "");
    const writer = new URL(getEnv("AUTH_DATABASE_URL") ?? "");
    if (
      !sameMysqlTarget(reader, writer) ||
      !reader.username ||
      !writer.username ||
      reader.username === writer.username
    )
      throw new Error("Invalid auth target");
  } catch {
    // Fixed text: nothing from either URL.
    console.error(
      "[auth] Login-only auth database target is invalid alert=login-only-database-target-invalid",
    );
    throw new Error("Login-only auth requires a separate identity on the content database");
  }
}
