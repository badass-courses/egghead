import { Config, ConfigProvider, Effect } from "effect";

import { getEnv } from "../env";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";

/** Exact opt-in; malformed lookalikes do not open a writer. */
export const authEnabledConfig = Config.String("EGGHEAD_AUTH_ENABLED").pipe(
  Config.withDefault(""),
  Config.map((value) => value === "1"),
);

/**
 * Capability sketch: read-only -- flag=1 in beta --> beta-auth.
 * Disabling the flag restores read-only. This never changes the runtime or its
 * content/commerce fences; local-on-Vercel stays read-only in either case.
 */
export function getAuthMode(): "read-only" | "beta-auth" | "standard" {
  if (!isReadOnlyBeta()) return "standard";
  if (
    getEggheadRuntime() === "beta" &&
    Effect.runSync(authEnabledConfig.parse(ConfigProvider.fromEnv()))
  )
    return "beta-auth";
  return "read-only";
}

export function isAuthEnabled() {
  return getAuthMode() !== "read-only";
}

export function isBetaAuthEnabled() {
  return getAuthMode() === "beta-auth";
}

/** Missing configuration must not turn an erased identity into a permitted send. */
export function requireBetaAuthSuppressionKey() {
  if (isBetaAuthEnabled() && !getEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY")) {
    throw new Error("Beta auth requires the erasure suppression key");
  }
}
