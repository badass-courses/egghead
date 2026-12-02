import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { shadowEventSchema } from "../shadow/projection";
import { dispatchGrantEvent, type GrantDependencies } from "./handler";
import { grantDependencies } from "./configuration";

/** Lifecycle: inspect -> approved exact GET -> lock original claim/receipt ->
 * fresh ownership/access evaluation -> append resolution + updates atomically.
 * Identity repair itself is a separately approved support action, never here.
 */
export async function reconcileParkedGrant(input: {
  eventId: string;
  apply: boolean;
  operator?: string | undefined;
  dependencies: GrantDependencies;
  readEvent: (id: string) => Promise<unknown>;
  now?: number;
}) {
  if (!/^evt_[a-zA-Z0-9_]{1,180}$/.test(input.eventId))
    throw new Error("Exact Stripe event id required");
  const original = await input.dependencies.store.inspectParked(input.eventId);
  if (!original || original.eventId !== input.eventId)
    throw new Error("No parked event to reconcile");
  if (!input.apply || original.resolution)
    return { mode: input.apply ? "already_resolved" : "inspect", ...original };
  if (!input.operator || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.operator))
    throw new Error("Explicit operator reference required");
  const event = shadowEventSchema.parse(await input.readEvent(input.eventId));
  if (event.id !== input.eventId) throw new Error("Stripe event identity mismatch");
  const result = await dispatchGrantEvent(event, input.dependencies, input.now ?? Date.now(), {
    operator: input.operator,
  });
  if (result.status === "ignored") throw new Error("Unsupported reconciliation event");
  return {
    mode: result.status === "duplicate" ? "already_resolved" : "resolved",
    eventId: input.eventId,
    resolution: (await input.dependencies.store.inspectParked(input.eventId))?.resolution ?? null,
  };
}

export async function runGrantReconcile(
  env: Record<string, string | undefined>,
  args: string[],
  request: typeof fetch = fetch,
) {
  const { values } = parseArgs({
    args,
    options: {
      event: { type: "string" },
      apply: { type: "boolean" },
      operator: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.event || (values.apply && env["GRANT_RECONCILE_APPLY_APPROVED"] !== "1"))
    throw new Error("Exact event and explicit reconciliation apply approval required");
  const dependencies = grantDependencies(env);
  const key = env["STRIPE_SHADOW_READ_KEY"];
  if (!key) throw new Error("Reconciliation Stripe read key required");
  return reconcileParkedGrant({
    eventId: values.event,
    apply: values.apply === true,
    operator: values.operator,
    dependencies,
    readEvent: async (id) => {
      // Path is built only from the validated event id above. No arbitrary URL,
      // local event payload, redirect, mutation, or response-body logging.
      const response = await request(`https://api.stripe.com/v1/events/${encodeURIComponent(id)}`, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error("Reconciliation Stripe read failed");
      return response.json();
    },
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.info(JSON.stringify(await runGrantReconcile(process.env, process.argv.slice(2))));
  } catch {
    console.error(
      JSON.stringify({
        name: "subscription.grants.reconcile.failed",
        reason: "approval_identity_or_storage_unresolved",
      }),
    );
    process.exitCode = 1;
  }
}
