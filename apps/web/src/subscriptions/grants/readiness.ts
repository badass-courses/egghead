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
let alarm: { reason: string; until: number } | null = null;
/** A public probe cannot amplify alarms; an unresolved outage re-alarms every minute. */
export function reportGrantWriterAlarm(reason: string) {
  const now = Date.now();
  if (alarm?.reason === reason && alarm.until > now) return;
  console.error(
    JSON.stringify({ event: "configuration_alarm", name: "subscription.grants.unready", reason }),
  );
  alarm = { reason, until: now + 60_000 };
}
/** Degraded grant delivery must not take the content app down. */
export function reportGrantWriterReadiness(env: Record<string, string | undefined> = process.env) {
  const readiness = grantWriterReadiness(env);
  if (readiness.enabled && !readiness.ready) reportGrantWriterAlarm(readiness.reason);
  return readiness;
}
export function assertGrantWriterConfiguration(
  env: Record<string, string | undefined> = process.env,
) {
  const readiness = grantWriterReadiness(env);
  if (readiness.enabled && !readiness.ready)
    throw new Error("Grant writer requires EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
}
