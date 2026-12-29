import { isEggheadSubscription, type TenantCatalogue } from "@egghead/core/egghead-tenant";
import { ownerAt, readOwnerMarker } from "@egghead/core/owner-timeline";
import { z } from "zod";
import { mapInOrder } from "../grants/in-order";
import type { RenewalRecipient } from "../renewal/recipient";

const planSchema = z.object({
  id: z.string().min(1),
  created: z.number().int().positive(),
  metadata: z.record(z.string(), z.string()).default({}),
  customer: z.object({ id: z.string().min(1), metadata: z.unknown() }),
  items: z.object({
    data: z
      .array(
        z.object({
          price: z.object({
            currency: z.string(),
            recurring: z.object({ interval: z.string() }),
          }),
        }),
      )
      .min(1),
  }),
});
const idSchema = z.object({ id: z.string() });

export type ReceiptPlanStatus =
  | "would-send"
  | "erased"
  | "other-site"
  /** It has an owner here, but our catalogue doesn't count it as ours: no receipt. */
  | "not-recognised"
  | "owner-missing"
  | "owner-unavailable"
  | "mixed-interval"
  | "other-currency"
  | "unreadable";
type ReceiptPlan = {
  subscriptionId: string | null;
  billedBy: "rails" | "cb" | "unknown";
  status: ReceiptPlanStatus;
};
const FINE = new Set<ReceiptPlanStatus>(["would-send", "erased", "other-site"]);

/** Who would get the receipt if every running plan were paid now? Reads only, and only the
 * ids of plans with a problem come out. Before Rails goes silent, that list has to be empty. */
export async function dryRunReceipts(
  deps: {
    running(): Promise<unknown[]>;
    recipient(id: string, customerId: string): Promise<RenewalRecipient | null>;
    suppressed(recipient: RenewalRecipient, created: number): Promise<boolean>;
    catalogue?: TenantCatalogue;
  },
  now: number,
) {
  const plans = await mapInOrder(await deps.running(), async (raw): Promise<ReceiptPlan> => {
    const parsed = planSchema.safeParse(raw);
    if (!parsed.success)
      return {
        subscriptionId: idSchema.safeParse(raw).data?.id ?? null,
        billedBy: "unknown",
        status: "unreadable",
      };
    const plan = parsed.data;
    const billedBy = ownerAt(readOwnerMarker(plan.customer.metadata).timeline, now);
    const row = (status: ReceiptPlanStatus) => ({ subscriptionId: plan.id, billedBy, status });
    const ours = isEggheadSubscription(raw, plan.metadata, deps.catalogue);
    let owner: RenewalRecipient | null;
    let erased: boolean;
    try {
      owner = await deps.recipient(plan.id, plan.customer.id);
      erased = owner !== null && (await deps.suppressed(owner, plan.created));
    } catch {
      return row("owner-unavailable");
    }
    if (!ours) return row(owner ? "not-recognised" : "other-site");
    if (!owner) return row("owner-missing");
    if (erased) return row("erased");
    const prices = plan.items.data.map((item) => item.price);
    if (prices.some((price) => price.currency !== "usd")) return row("other-currency");
    if (new Set(prices.map((price) => price.recurring.interval)).size > 1)
      return row("mixed-interval");
    return row("would-send");
  });
  const counts: Record<string, Record<string, number>> = {};
  for (const { billedBy, status } of plans) {
    const side = (counts[billedBy] ??= {});
    side[status] = (side[status] ?? 0) + 1;
  }
  return { counts, problems: plans.filter((plan) => !FINE.has(plan.status)) };
}
