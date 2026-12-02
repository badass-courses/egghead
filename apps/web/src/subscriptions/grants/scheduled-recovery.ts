import { shadowEventSchema } from "../shadow/projection";
import { mapInOrder } from "./in-order";
import { catchUpGrantEvents } from "./catch-up";
import { grantDependencies } from "./configuration";
import { grantWriterEnabled } from "./policy";
export const CONFIG_RECOVERY_RETENTION_SECONDS = 29 * 86400;
export class GrantRecoveryIncomplete extends Error {
  constructor(readonly events: string[]) {
    super("Scheduled grant recovery has failed events");
    this.name = "GrantRecoveryIncomplete";
  }
}
export function configurationRecoveryEnabled(
  env: Record<string, string | undefined> = process.env,
) {
  return grantWriterEnabled(env) && Boolean(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
}
export async function runScheduledGrantRecovery(input: {
  enabled: () => boolean;
  now: number;
  discover: (from: number, to: number) => Promise<string[]>;
  recover: (id: string, from: number, to: number) => Promise<unknown>;
}) {
  if (!input.enabled()) return { status: "disabled" as const };
  if (!Number.isSafeInteger(input.now) || input.now < 0)
    throw new Error("Invalid recovery observation time");
  const to = Math.floor(input.now / 1000),
    from = to - CONFIG_RECOVERY_RETENTION_SECONDS;
  const ids = await input.discover(from, to),
    failed: string[] = [];
  const outcomes = await mapInOrder(ids, async (id) => {
    if (!input.enabled()) return "disabled" as const;
    try {
      await input.recover(id, from, to);
      return "complete" as const;
    } catch {
      failed.push(id);
      console.error(
        JSON.stringify({ name: "subscription.grants.recovery_failed", stripeEventId: id }),
      );
      return "failed" as const;
    }
  });
  if (failed.length) throw new GrantRecoveryIncomplete(failed);
  if (outcomes.includes("disabled")) return { status: "disabled" as const };
  return { status: "complete" as const, examined: ids.length };
}
export async function recoverConfigurationGrantEvent(input: {
  eventId: string;
  from: number;
  to: number;
  now: number;
  env?: Record<string, string | undefined>;
  readEvent?: (id: string) => Promise<unknown>;
}) {
  const env = input.env ?? process.env;
  if (!configurationRecoveryEnabled(env)) throw new Error("Grant recovery disabled or key missing");
  const dependencies = grantDependencies(env);
  const readEvent =
    input.readEvent ??
    (async (id: string) => {
      const key = env["STRIPE_SHADOW_READ_KEY"];
      if (!key) throw new Error("Recovery reader not configured");
      const response = await fetch("https://api.stripe.com/v1/events/" + encodeURIComponent(id), {
        method: "GET",
        redirect: "error",
        headers: { Authorization: "Bearer " + key },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error("Retained recovery event unavailable");
      return response.json();
    });
  const raw = shadowEventSchema.parse(await readEvent(input.eventId));
  if (raw.id !== input.eventId) throw new Error("Recovery event identity mismatch");
  const result = await catchUpGrantEvents({
    mode: "apply",
    approved: true,
    onlyConfiguration: true,
    from: input.from,
    to: input.to,
    now: input.now,
    configure: () => dependencies,
    stripe: {
      events: async function* () {
        yield raw;
      },
    },
  });
  if (result.failures.length)
    throw new GrantRecoveryIncomplete(result.failures.map((row) => row.eventId));
  return { complete: result.complete, parked: result.parked.length };
}
