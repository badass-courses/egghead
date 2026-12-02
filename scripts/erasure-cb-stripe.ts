import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import type { StripeEvidence } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";

const customer = z.object({ id: z.string(), email: z.string().nullable().optional() });
const subscription = z.object({
  id: z.string(),
  created: z.number(),
  status: z.string(),
  current_period_start: z.number().optional(),
  canceled_at: z.number().nullable().optional(),
  ended_at: z.number().nullable().optional(),
});
const customerPage = z.object({ data: z.array(customer), has_more: z.boolean() });
const subscriptionPage = z.object({ data: z.array(subscription), has_more: z.boolean() });
const terminal = new Set(["canceled", "incomplete_expired"]);
export async function readStripe(input: {
  key: string;
  hmacKey: string;
  targets: Set<string>;
  onLive: () => void;
  linkedCustomers: Map<string, Set<string>>;
}): Promise<StripeEvidence> {
  const evidence: StripeEvidence = new Map(
    [...input.targets].map((hmac) => [hmac, { live: 0, latest: 0 }]),
  );
  const linked = new Map<string, Set<string>>(
    [...input.linkedCustomers].map(([id, hmacs]) => [id, new Set(hmacs)]),
  );
  const get = async (pathname: string, params: URLSearchParams): Promise<unknown> => {
    const response = await fetch(`https://api.stripe.com/v1/${pathname}?${params}`, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${input.key}`, "Stripe-Version": "2024-06-20" },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Stripe read failed");
    return response.json();
  };
  const readCustomers = async (cursor: string): Promise<void> => {
    const params = new URLSearchParams({ limit: "100" });
    if (cursor) params.set("starting_after", cursor);
    const page = customerPage.parse(await get("customers", params));
    await sequence(page.data, async (c) => {
      if (!c.email || !normalizeSuppressionEmail(c.email)) return;
      const hmac = await suppressionHmac(c.email, input.hmacKey);
      if (!evidence.has(hmac)) return;
      const targets = linked.get(c.id) ?? new Set<string>();
      targets.add(hmac);
      linked.set(c.id, targets);
    });
    if (page.has_more) {
      const next = page.data.at(-1)?.id;
      if (!next || next === cursor) throw new Error("invalid Stripe pagination");
      await readCustomers(next);
    }
  };
  const readSubscriptions = async (
    customerId: string,
    hmacs: Set<string>,
    cursor: string,
  ): Promise<void> => {
    const params = new URLSearchParams({ customer: customerId, status: "all", limit: "100" });
    if (cursor) params.set("starting_after", cursor);
    const page = subscriptionPage.parse(await get("subscriptions", params));
    for (const sub of page.data) {
      let live = false;
      for (const hmac of hmacs) {
        const state = evidence.get(hmac);
        if (!state) continue;
        state.latest = Math.max(
          state.latest,
          sub.created * 1000,
          (sub.current_period_start ?? 0) * 1000,
          (sub.canceled_at ?? 0) * 1000,
          (sub.ended_at ?? 0) * 1000,
        );
        if (!terminal.has(sub.status)) {
          state.live++;
          live = true;
        }
      }
      if (live) input.onLive();
    }
    if (page.has_more) {
      const next = page.data.at(-1)?.id;
      if (!next || next === cursor) throw new Error("invalid Stripe pagination");
      await readSubscriptions(customerId, hmacs, next);
    }
  };
  // An email scan alone misses customers whose email changed. Read both known CB
  // provider links and every HMAC-matched Stripe customer, including duplicates.
  await readCustomers("");
  await sequence([...linked], ([id, hmacs]) => readSubscriptions(id, hmacs, ""));
  return evidence;
}
