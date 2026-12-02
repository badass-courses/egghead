import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { SHADOW_STRIPE_EVENTS, shadowEventSchema } from "../shadow/projection";
import { createShadowStripeEventsReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { dispatchGrantEvent, type GrantDependencies } from "./handler";
import { grantDependencies } from "./configuration";
import { replayGetFetch } from "./replay-fetch";
import { GrantMissingRefusal } from "./store";

const supported = new Set<string>(SHADOW_STRIPE_EVENTS);
const envelope = z.object({ type: z.string() });
const retentionSeconds = 29 * 86400;
class CatchUpWindowError extends Error {}
type CatchUpMode =
  | { mode: "dry-run" }
  | { mode: "apply"; approved: true; configure: () => GrantDependencies };

/** validated -> pages -> (count | dispatch atomic transaction) -> next -> complete.
 * Failure aborts. Restart the same bounded window: real event claims dedupe both
 * this command and live delivery. Never synthesize event ids or delete claims.
 */
export async function catchUpGrantEvents(
  input: CatchUpMode & {
    stripe: Pick<ShadowStripeReader, "events">;
    from: number;
    to: number;
    now?: number;
  },
) {
  const now = input.now ?? Date.now();
  const second = Math.floor(now / 1000);
  if (
    !Number.isSafeInteger(input.from) ||
    !Number.isSafeInteger(input.to) ||
    input.from < second - retentionSeconds ||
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
    outcomes,
  };
  for await (const raw of input.stripe.events(input.from, input.to)) {
    result.enumerated++;
    if (!supported.has(envelope.parse(raw).type)) {
      result.ignored++;
      continue;
    }
    const event = shadowEventSchema.parse(raw);
    if (event.created < input.from || event.created >= input.to)
      throw new Error("Catch-up event outside requested window");
    result.supported++;
    if (input.mode === "dry-run") continue;
    // Fresh deadline-bearing deps for EACH event, never a 12-second dependency
    // object reused across an entire catch-up. No backoff while holding locks.
    const dependencies = input.configure();
    const original = await dependencies.store.inspectParked(event.id);
    const recover = Boolean(
      dependencies.erasureSupportKey &&
      original?.parked.reason === "config_missing_key" &&
      !original.resolution,
    );
    let applied: Awaited<ReturnType<typeof dispatchGrantEvent>>;
    try {
      applied = await dispatchGrantEvent(
        event,
        dependencies,
        input.now ?? Date.now(),
        recover
          ? { operator: "automatic_config_recovery", kind: "config_recovery", source: "catch_up" }
          : undefined,
      );
    } catch (error) {
      if (!(recover && error instanceof GrantMissingRefusal)) throw error;
      console.error(
        JSON.stringify({
          event: "support_fault",
          name: "grant_missing",
          code: "grant_missing",
          reason: "grant_missing",
          customerRef: original?.parked.customerRef ?? "unavailable",
          retryable: false,
        }),
      );
      if (!result.parked.includes(event.id)) result.parked.push(event.id);
      continue;
    }
    const parked =
      applied.status === "complete"
        ? applied.receipt.parked
        : applied.status === "duplicate"
          ? applied.parked
          : undefined;
    if (parked) {
      // Original parked receipts are immutable. A linked resolution, not
      // redelivery or deletion, removes the event from the unresolved list.
      const retained = await dependencies.store.inspectParked(event.id);
      if (retained?.resolution) result.duplicate++;
      else if (!result.parked.includes(event.id)) result.parked.push(event.id);
      continue;
    }
    if (applied.status === "duplicate") result.duplicate++;
    else if (applied.status === "complete") {
      result.complete++;
      for (const row of applied.receipt.outcomes)
        result.outcomes[row.reason] = (result.outcomes[row.reason] ?? 0) + 1;
    } else throw new Error("Supported catch-up event was not receipted");
  }
  return result;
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
    console.info(JSON.stringify(await runGrantCatchUp(process.env, process.argv.slice(2))));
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
