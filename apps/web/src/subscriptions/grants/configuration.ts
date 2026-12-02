import { createShadowStripeReader } from "../shadow/stripe-reader";
import { grantWriterEnabled } from "./policy";
import { createMysqlGrantStore } from "./mysql-store";
import type { GrantDependencies } from "./handler";
import { requireApprovedPauseWaivers } from "./pause-waivers";

/** Construct per verified request; never cache these deadline-bearing dependencies.
 * No reader/admin/auth credential fallback.
 */
export function grantDependencies(
  env: Record<string, string | undefined> = process.env,
): GrantDependencies {
  if (!grantWriterEnabled(env)) throw new Error("Imported grant writer disabled");
  const url = env["GRANT_WRITER_DATABASE_URL"];
  const username = env["GRANT_WRITER_USERNAME"];
  const key = env["STRIPE_SHADOW_READ_KEY"];
  if (
    env["VERCEL_ENV"] !== "production" ||
    env["GRANT_WRITER_DB_APPROVED"] !== "1" ||
    !url ||
    !username ||
    !key
  )
    throw new Error("Imported grant writer not provisioned");
  const pauseWaivers = requireApprovedPauseWaivers(env["GRANT_WRITER_PAUSE_WAIVERS"]);
  const deadline = AbortSignal.timeout(12_000);
  return {
    store: createMysqlGrantStore(url, username),
    pauseWaivers,
    stripe: createShadowStripeReader(key, (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.any([deadline, AbortSignal.timeout(3_000)]) }),
    ),
    log: (summary) => console.info(JSON.stringify(summary)),
  };
}
