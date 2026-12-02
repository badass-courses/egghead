import { grantWriterEnabled } from "./policy";

export function grantWriterReadiness(env: Record<string, string | undefined> = process.env) {
  const enabled = grantWriterEnabled(env);
  return {
    enabled,
    ready: enabled && Boolean(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]),
    reason: !enabled
      ? "disabled"
      : env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]
        ? "configured"
        : "erasure_support_key_missing",
  };
}
/** Degraded grant delivery must not take the content app down. */
export function reportGrantWriterReadiness(env: Record<string, string | undefined> = process.env) {
  const readiness = grantWriterReadiness(env);
  if (readiness.enabled && !readiness.ready)
    console.error(
      JSON.stringify({
        event: "configuration_alarm",
        name: "subscription.grants.unready",
        reason: readiness.reason,
      }),
    );
  return readiness;
}
export function assertGrantWriterConfiguration(
  env: Record<string, string | undefined> = process.env,
) {
  const readiness = grantWriterReadiness(env);
  if (readiness.enabled && !readiness.ready)
    throw new Error("Grant writer requires EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
}
