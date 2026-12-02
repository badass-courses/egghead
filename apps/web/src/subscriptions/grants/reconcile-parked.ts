import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { erasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
import { shadowEventSchema, type ShadowEvent } from "../shadow/projection";
import { dispatchGrantEvent, type GrantDependencies } from "./handler";
import { grantDependencies } from "./configuration";
import {
  GrantMissingRefusal,
  type GrantResolutionEvaluation,
  type ParkedInspection,
} from "./store";

export class StripeEventExpired extends Error {
  constructor() {
    super("Retained event unavailable; an exact reviewed subject is required");
  }
}
type ExpiredSubject = { kind: "subscription" | "invoice"; id: string };
const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const referenceId = (value: z.infer<typeof reference>) =>
  typeof value === "string" ? value : value?.id;
const subjectSchema = z.object({
  id: z.string(),
  customer: reference,
  subscription: reference,
  parent: z
    .object({ subscription_details: z.object({ subscription: reference }).optional() })
    .nullish(),
});

async function expiredEvaluation(input: {
  subject: ExpiredSubject;
  original: ParkedInspection;
  dependencies: GrantDependencies;
  readSubject: (subject: ExpiredSubject) => Promise<unknown>;
  now: number;
}) {
  const key = input.dependencies.erasureSupportKey;
  if (!key) throw new Error("Expired reconciliation requires the original suppression key");
  const raw = subjectSchema.parse(await input.readSubject(input.subject));
  if (raw.id !== input.subject.id) throw new Error("Exact subject identity mismatch");
  const customerId = referenceId(raw.customer);
  if (!customerId || !/^cus_[a-zA-Z0-9_]{1,180}$/.test(customerId))
    throw new Error("Subject customer not proved");
  const customer = await erasureSentinelSupportFault({ customerId, key });
  // An unavailable original reference cannot establish this binding. Never
  // close it by guessing or linking by email, actor id or a local payload.
  if (customer.customerRef !== input.original.parked.customerRef)
    throw new Error("Expired subject customer binding mismatch");
  const subscriptionId =
    input.subject.kind === "subscription"
      ? raw.id
      : (referenceId(raw.subscription) ??
        referenceId(raw.parent?.subscription_details?.subscription));
  if (!subscriptionId || !/^sub_[a-zA-Z0-9_]{1,180}$/.test(subscriptionId))
    throw new GrantMissingRefusal();
  const subjectRef = (
    await erasureSentinelSupportFault({
      customerId: `grant-resolution-subject:v1:${input.subject.kind}:${raw.id}`,
      key,
    })
  ).customerRef;
  if (!subjectRef) throw new Error("Missing keyed subject reference");
  // This is an explicit current-state evaluation of the retained claim, NOT a
  // reconstructed historical event. The same live projection re-fetches this
  // subscription before and after locks and independently proves payment.
  const event: ShadowEvent = {
    id: input.original.eventId,
    type: "customer.subscription.updated",
    created: Math.floor((input.original.index?.parkedAt ?? input.original.observedAt) / 1000),
    data: { object: { id: subscriptionId } },
  };
  const resolution: GrantResolutionEvaluation = {
    kind: "expired",
    source: input.subject.kind === "subscription" ? "subscription_get" : "invoice_get",
    subjectRef,
    expectedCustomerId: customerId,
  };
  return { event, resolution };
}

/** inspect -> exact GET -> original claim/receipt locks -> same live projection
 * -> append applied/noop/expired. Missing target/proof stays parked. */
export async function reconcileParkedGrant(input: {
  eventId: string;
  apply: boolean;
  operator?: string | undefined;
  dependencies: GrantDependencies;
  readEvent: (id: string) => Promise<unknown>;
  expiredSubject?: ExpiredSubject | undefined;
  readSubject?: ((subject: ExpiredSubject) => Promise<unknown>) | undefined;
  now?: number;
}) {
  if (!/^evt_[a-zA-Z0-9_]{1,180}$/.test(input.eventId))
    throw new Error("Exact Stripe event id required");
  if (
    input.expiredSubject &&
    !(
      input.expiredSubject.kind === "subscription"
        ? /^sub_[a-zA-Z0-9_]{1,180}$/
        : /^in_[a-zA-Z0-9_]{1,180}$/
    ).test(input.expiredSubject.id)
  )
    throw new Error("Exact reviewed subject id required");
  const original = await input.dependencies.store.inspectParked(input.eventId);
  if (!original || original.eventId !== input.eventId)
    throw new Error("No parked event to reconcile");
  if (!input.apply || original.resolution)
    return { mode: input.apply ? "already_resolved" : "inspect", ...original };
  if (!input.operator || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.operator))
    throw new Error("Explicit operator reference required");
  const now = input.now ?? Date.now();
  try {
    let evaluation: { event: ShadowEvent; resolution: GrantResolutionEvaluation };
    try {
      const event = shadowEventSchema.parse(await input.readEvent(input.eventId));
      if (event.id !== input.eventId) throw new Error("Stripe event identity mismatch");
      evaluation = { event, resolution: { source: "event_get" } };
    } catch (error) {
      if (!(error instanceof StripeEventExpired) || !input.expiredSubject || !input.readSubject)
        throw error;
      evaluation = await expiredEvaluation({
        subject: input.expiredSubject,
        original,
        dependencies: input.dependencies,
        readSubject: input.readSubject,
        now,
      });
    }
    const result = await dispatchGrantEvent(evaluation.event, input.dependencies, now, {
      operator: input.operator,
      ...evaluation.resolution,
    });
    if (result.status === "ignored") throw new Error("Unsupported reconciliation event");
    return {
      mode: result.status === "duplicate" ? "already_resolved" : "resolved",
      eventId: input.eventId,
      resolution: (await input.dependencies.store.inspectParked(input.eventId))?.resolution ?? null,
    };
  } catch (error) {
    if (error instanceof GrantMissingRefusal)
      console.error(
        JSON.stringify({
          event: "support_fault",
          name: "grant_missing",
          code: "grant_missing",
          reason: "target_or_access_proof_missing",
          stripeEventId: input.eventId,
          customerRef: original.parked.customerRef,
          retryable: false,
        }),
      );
    throw error;
  }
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
      "expired-subscription": { type: "string" },
      "expired-invoice": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (
    !values.event ||
    (values.apply && env["GRANT_RECONCILE_APPLY_APPROVED"] !== "1") ||
    (values["expired-subscription"] && values["expired-invoice"])
  )
    throw new Error("Exact event and explicit reconciliation apply approval required");
  const dependencies = grantDependencies(env),
    key = env["STRIPE_SHADOW_READ_KEY"];
  if (!key) throw new Error("Reconciliation Stripe read key required");
  const read = async (resource: "events" | "subscriptions" | "invoices", id: string) => {
    const response = await request(
      `https://api.stripe.com/v1/${resource}/${encodeURIComponent(id)}`,
      {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
        signal: AbortSignal.timeout(3000),
      },
    );
    if (resource === "events" && response.status === 404) throw new StripeEventExpired();
    if (!response.ok) throw new Error("Reconciliation Stripe read failed");
    return response.json();
  };
  const expiredSubject: ExpiredSubject | undefined = values["expired-subscription"]
    ? { kind: "subscription", id: values["expired-subscription"] }
    : values["expired-invoice"]
      ? { kind: "invoice", id: values["expired-invoice"] }
      : undefined;
  return reconcileParkedGrant({
    eventId: values.event,
    apply: values.apply === true,
    operator: values.operator,
    dependencies,
    expiredSubject,
    readEvent: (id) => read("events", id),
    readSubject: (subject) =>
      read(subject.kind === "subscription" ? "subscriptions" : "invoices", subject.id),
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.info(JSON.stringify(await runGrantReconcile(process.env, process.argv.slice(2))));
  } catch (error) {
    console.error(
      JSON.stringify({
        name: "subscription.grants.reconcile.failed",
        reason:
          error instanceof GrantMissingRefusal
            ? "grant_missing"
            : "approval_identity_or_storage_unresolved",
      }),
    );
    process.exitCode = 1;
  }
}
