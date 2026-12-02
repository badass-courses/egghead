import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { SHADOW_STRIPE_EVENTS, shadowEventSchema } from "../shadow/projection";
import { createShadowStripeEventsReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { dispatchGrantEvent, type GrantDependencies } from "./handler";
import { grantDependencies } from "./configuration";
import { replayGetFetch } from "./replay-fetch";
import { GrantMissingRefusal } from "./store";
import { GrantSchemaMissing } from "./schema";
import { reportGrantWriterAlarm } from "./readiness";

const supported = new Set<string>(SHADOW_STRIPE_EVENTS);
const envelope = z.object({ type: z.string() });
const retentionSeconds = 29 * 86400;
class CatchUpWindowError extends Error {}
type CatchUpMode =
  | { mode: "dry-run" }
  | { mode: "apply"; approved: true; configure: () => GrantDependencies };

/** validated -> pages -> (count | dispatch atomic transaction) -> next -> complete.
 * Event failures accumulate; CLI exits nonzero after the bounded window. Restart: real event claims dedupe both
 * this command and live delivery. Never synthesize event ids or delete claims.
 */
export async function catchUpGrantEvents(
  input: CatchUpMode & {
    stripe: Pick<ShadowStripeReader, "events">;
    from: number;
    to: number;
    now?: number;
    onlyConfiguration?: boolean;
    /** Exact authenticated Event GET only; bulk enumeration retains the 29-day margin. */
    retainedConfigurationEventId?: string;
  },
) {
  const now = input.now ?? Date.now();
  const second = Math.floor(now / 1000);
  if (
    !Number.isSafeInteger(input.from) ||
    !Number.isSafeInteger(input.to) ||
    (input.retainedConfigurationEventId &&
      (input.mode !== "apply" || !input.onlyConfiguration || input.to !== input.from + 1)) ||
    input.from < second - (input.retainedConfigurationEventId ? 30 * 86400 : retentionSeconds) ||
    input.from >= input.to ||
    input.to > second + 1
  )
    throw new CatchUpWindowError("Catch-up window outside Stripe event retention or invalid");
  const outcomes: Record<string, number> = {};
  const parkedEvents: string[] = [];
  const result = {
    mode: input.mode,
    enumerated: 0,
    supported: 0,
    ignored: 0,
    complete: 0,
    duplicate: 0,
    parked: parkedEvents,
    failures: [] as {
      eventId: string;
      reason: "grant_missing" | "grant_schema_missing" | "event_processing_failed";
    }[],
    outcomes,
  };
  for await (const raw of input.stripe.events(input.from, input.to)) {
    result.enumerated++;
    const reference = z.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]+$/) }).safeParse(raw);
    const eventId = reference.success ? reference.data.id : "unavailable";
    let indexedParked = false;
    try {
      if (!supported.has(envelope.parse(raw).type)) {
        result.ignored++;
        continue;
      }
      const event = shadowEventSchema.parse(raw);
      if (input.retainedConfigurationEventId && event.id !== input.retainedConfigurationEventId)
        throw new CatchUpWindowError("Exact recovery event changed");
      if (event.created < input.from || event.created >= input.to)
        throw new CatchUpWindowError("Catch-up event outside requested window");
      result.supported++;
      if (input.mode === "dry-run") continue;
      // Fresh deadline-bearing deps for EACH event, never a 12-second dependency
      // object reused across an entire catch-up. No backoff while holding locks.
      const dependencies = input.configure();
      const run = async (store: GrantDependencies["store"]) => {
        const original = await store.inspectParked(event.id);
        indexedParked = Boolean(original?.index && !original.resolution);
        if (
          input.onlyConfiguration &&
          (!indexedParked || original?.index?.reason !== "config_missing_key")
        ) {
          result.ignored++;
          return;
        }
        const recover = Boolean(
          dependencies.erasureSupportKey &&
          original?.index?.reason === "config_missing_key" &&
          !original.resolution,
        );
        const applied = await dispatchGrantEvent(
          event,
          { ...dependencies, store },
          input.now ?? Date.now(),
          recover
            ? { operator: "automatic_config_recovery", kind: "config_recovery", source: "catch_up" }
            : undefined,
        );
        const parked =
          applied.status === "complete"
            ? applied.receipt.parked
            : applied.status === "duplicate"
              ? applied.parked
              : undefined;
        if (parked) {
          const retained = await store.inspectParked(event.id);
          if (retained?.resolution) result.duplicate++;
          else if (!result.parked.includes(event.id)) result.parked.push(event.id);
          return;
        }
        if (applied.status === "duplicate") result.duplicate++;
        else if (applied.status === "complete") {
          result.complete++;
          for (const row of applied.receipt.outcomes)
            result.outcomes[row.reason] = (result.outcomes[row.reason] ?? 0) + 1;
        } else throw new Error("Supported catch-up event was not receipted");
      };
      if (dependencies.store.withEventConnection) await dependencies.store.withEventConnection(run);
      else await run(dependencies.store);
    } catch (error) {
      if (error instanceof CatchUpWindowError) throw error;
      if (error instanceof GrantSchemaMissing) reportGrantWriterAlarm("grant_schema_missing");
      const reason =
        error instanceof GrantSchemaMissing
          ? "grant_schema_missing"
          : error instanceof GrantMissingRefusal
            ? "grant_missing"
            : "event_processing_failed";
      result.failures.push({ eventId, reason });
      console.error(
        JSON.stringify({
          event: "support_fault",
          name: "subscription.grants.catch_up.event_failed",
          code: reason,
          reason,
          stripeEventId: eventId,
          retryable: reason !== "grant_missing",
        }),
      );
      if (indexedParked && !result.parked.includes(eventId)) result.parked.push(eventId);
      // Failure is reported at the end, never a reason to starve later renewals.
    }
  }
  return result;
}

export function grantCatchUpExitCode(result: { failures: readonly unknown[] }): 0 | 1 {
  return result.failures.length ? 1 : 0;
}

export async function runGrantCatchUp(env: Record<string, string | undefined>, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      apply: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.from || (values.apply && values["dry-run"]))
    throw new Error("Catch-up requires from and exactly one mode");
  const from = Math.floor(Date.parse(values.from) / 1000),
    to = values.to ? Math.ceil(Date.parse(values.to) / 1000) : Math.floor(Date.now() / 1000);
  const key = env["STRIPE_SHADOW_READ_KEY"];
  if (!key) throw new Error("Catch-up read key missing");
  if (values.apply) {
    if (env["GRANT_CATCHUP_APPLY_APPROVED"] !== "1") throw new Error("Catch-up apply not approved");
    // Validate custody/runtime before listing; discard these unused deadlines.
    grantDependencies(env);
  }
  const stripe = createShadowStripeEventsReader(key, replayGetFetch());
  return values.apply
    ? catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure: () => grantDependencies(env),
        stripe,
        from,
        to,
      })
    : catchUpGrantEvents({ mode: "dry-run", stripe, from, to });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runGrantCatchUp(process.env, process.argv.slice(2));
    console.info(JSON.stringify(result));
    process.exitCode = grantCatchUpExitCode(result);
  } catch (error) {
    console.error(
      JSON.stringify({
        name: "subscription.grants.catch_up.failed",
        reason:
          error instanceof CatchUpWindowError
            ? "outside_event_retention_or_invalid_window"
            : "configuration_or_processing_failed",
      }),
    );
    process.exitCode = 1;
  }
}
