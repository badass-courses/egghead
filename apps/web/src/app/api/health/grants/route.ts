import { createHash, timingSafeEqual } from "node:crypto";
import { connection } from "next/server";
import {
  grantWriterConfigurationReadiness,
  reportGrantWriterAlarm,
} from "../../../../subscriptions/grants/readiness";
import { grantDependencies } from "../../../../subscriptions/grants/configuration";
import { GrantHealthCountCache } from "../../../../subscriptions/grants/health-count-cache";

const counts = new GrantHealthCountCache();
const configKeys = [
  "EGGHEAD_RUNTIME",
  "VERCEL_ENV",
  "VERCEL_PROJECT_NAME",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "EGGHEAD_GRANT_WRITER_ENABLED",
  "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
  "GRANT_WRITER_DATABASE_URL",
  "GRANT_WRITER_USERNAME",
  "GRANT_WRITER_DATABASE_NAME",
  "GRANT_WRITER_DB_APPROVED",
  "GRANT_WRITER_PAUSE_WAIVERS",
  "STRIPE_SHADOW_READ_KEY",
];
const digest = (text: string) => createHash("sha256").update(text).digest();
function permitsDetails(request: Request) {
  const expected = process.env["EGGHEAD_GRANT_HEALTH_KEY"];
  const supplied = request.headers.get("x-egghead-grants-health");
  return Boolean(expected && supplied && timingSafeEqual(digest(expected), digest(supplied)));
}

export async function GET(request: Request) {
  await connection();
  const readiness = grantWriterConfigurationReadiness();
  let snapshot: {
    enabled: boolean;
    ready: boolean;
    reason: string;
    parkedUnresolved: number | null;
  } = { ...readiness, parkedUnresolved: null };
  if (readiness.enabled && !readiness.ready) reportGrantWriterAlarm(readiness.reason);
  if (readiness.enabled && readiness.ready) {
    // Invalidate on relevant config changes, never on attacker-controlled headers.
    // Keep only the digest in the cache; no credential values enter responses.
    const key = digest(JSON.stringify(configKeys.map((name) => process.env[name]))).toString("hex");
    const result = await counts.read(key, () => grantDependencies().store.parkingHealth());
    if (result.kind === "available" && result.count.configMissingKey)
      reportGrantWriterAlarm("config_missing_key_pending");
    if (result.kind === "unavailable") reportGrantWriterAlarm(result.reason);
    snapshot =
      result.kind === "available"
        ? {
            ...readiness,
            ready: result.count.configMissingKey === 0,
            reason: result.count.configMissingKey ? "config_missing_key_pending" : readiness.reason,
            parkedUnresolved: result.count.unresolved,
          }
        : {
            enabled: true,
            ready: false,
            reason: result.reason,
            parkedUnresolved: null,
          };
  }
  const status = snapshot.enabled && !snapshot.ready ? 503 : 200;
  const headers = { "cache-control": "no-store" };
  // Public liveness/readiness is status-only. Counts and reasons require a
  // separately provisioned operator header, compared at fixed digest length.
  return permitsDetails(request)
    ? Response.json(snapshot, { status, headers })
    : new Response(null, { status, headers });
}
