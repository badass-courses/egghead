import { createShadowStripeReader } from "../shadow/stripe-reader";
import { grantWriterEnabled } from "./policy";
import { assertGrantWriterConfiguration } from "./readiness";
import { createMysqlGrantStore } from "./mysql-store";
import type { GrantDependencies } from "./handler";
import { requireApprovedPauseWaivers } from "./pause-waivers";
import { getEggheadRuntime } from "../../runtime";
import { createTeamPeriodReader } from "./team-period";
import { createConfirmationReader } from "./confirmation";
import { reportSubscriptionAlert } from "../alerts";

/** Construct per verified request; never cache these deadline-bearing dependencies.
 * No reader/admin/auth credential fallback.
 */
function buildGrantDependencies(
  env: Record<string, string | undefined>,
  keyMode: "required" | "event-fallback",
): GrantDependencies {
  if (!grantWriterEnabled(env)) throw new Error("Imported grant writer disabled");
  if (keyMode === "required") assertGrantWriterConfiguration(env);
  const url = env["GRANT_WRITER_DATABASE_URL"];
  const username = env["GRANT_WRITER_USERNAME"];
  const key = env["STRIPE_SHADOW_READ_KEY"];
  const database = env["GRANT_WRITER_DATABASE_NAME"];
  if (
    env["VERCEL_ENV"] !== "production" ||
    getEggheadRuntime() !== "production" ||
    env["GRANT_WRITER_DB_APPROVED"] !== "1" ||
    !url ||
    !username ||
    !database ||
    !key
  )
    throw new Error("Imported grant writer not provisioned");
  const pauseWaivers = requireApprovedPauseWaivers(env["GRANT_WRITER_PAUSE_WAIVERS"]);
  const deadline = AbortSignal.timeout(12_000);
  const read: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.any([deadline, AbortSignal.timeout(3_000)]) });
  return {
    store: createMysqlGrantStore(url, username, database),
    erasureSupportKey: env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    pauseWaivers,
    stripe: createShadowStripeReader(key, read),
    readTeamPeriod: createTeamPeriodReader(key, read),
    readConfirmation: createConfirmationReader(key, read),
    log: (summary) => {
      const unknown = summary.counts["payer_evidence_unknown"] ?? 0;
      if (unknown > 0)
        console.warn(
          JSON.stringify({ name: "subscription.grants.payer_evidence_unknown", count: unknown }),
        );
      // No delivery follows this one, and the grants run out at their old end.
      if ((summary.counts["payment_state_unclear"] ?? 0) > 0)
        reportSubscriptionAlert("grant-confirmation-unclear", { reason: "payment_state" });
      console.info(JSON.stringify(summary));
    },
  };
}

/** Config load, readiness and operator tools require the named key. */
export function grantDependencies(
  env: Record<string, string | undefined> = process.env,
): GrantDependencies {
  return buildGrantDependencies(env, "required");
}
/** Signature-verified delivery. Startup reports degradation without taking
 * content down; a missing support key parks eligible work durably instead of
 * creating a configuration-only webhook retry loop. */
export function grantEventDependencies(
  env: Record<string, string | undefined> = process.env,
): GrantDependencies {
  return buildGrantDependencies(env, "event-fallback");
}
