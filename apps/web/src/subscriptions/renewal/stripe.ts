import { z } from "zod";
import { scopedStripeFetch } from "../shadow/stripe-reader";
import { renewalDay } from "./policy";

const pageSchema = z.object({ data: z.array(z.unknown()), has_more: z.boolean() });
const cursorSchema = z.object({ id: z.string().min(1) });

/** Date envelope is intentionally wider than the Chicago day. The local policy
 * remains authoritative across DST; Stripe bounds only avoid scanning history.
 */
export function renewalStripeWindow(day: string) {
  const from = Date.parse(`${renewalDay(day)}T00:00:00Z`) / 1000;
  return { from, to: from + 30 * 3600 };
}
export function renewalStripeSubscriptions(key: string, request: typeof fetch = fetch) {
  const send = scopedStripeFetch(request, "projection");
  return async (day: string): Promise<unknown[]> => {
    const { from, to } = renewalStripeWindow(day);
    const result: unknown[] = [];
    const pages = async (after?: string): Promise<void> => {
      const query = new URLSearchParams({
        status: "all",
        limit: "100",
        "current_period_end[gte]": String(from),
        "current_period_end[lt]": String(to),
        ...(after ? { starting_after: after } : {}),
      });
      const response = await send(`https://api.stripe.com/v1/subscriptions?${query}`, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
      });
      if (!response.ok) throw new Error(`Renewal Stripe list unavailable: HTTP ${response.status}`);
      const page = pageSchema.parse(await response.json());
      result.push(...page.data);
      if (!page.has_more) return;
      const cursor = cursorSchema.parse(page.data.at(-1)).id;
      if (cursor === after) throw new Error("Renewal Stripe pagination made no progress");
      return pages(cursor);
    };
    await pages();
    return result;
  };
}
