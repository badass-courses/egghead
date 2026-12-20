import { z } from "zod";
import { isEggheadSubscription, type TenantCatalogue } from "@egghead/core/egghead-tenant";

const seconds = z.number().int().nonnegative().safe();
const reference = z.union([z.string().min(1), z.object({ id: z.string().min(1) })]);
const item = z.object({
  current_period_end: seconds.optional(),
  price: z.object({
    id: z.string(),
    product: reference.optional(),
    recurring: z
      .object({ interval: z.string(), interval_count: z.number().int().positive() })
      .nullable()
      .optional(),
  }),
});
export const renewalSubscriptionSchema = z.object({
  id: z.string().min(1),
  customer: reference,
  created: seconds,
  status: z.string(),
  cancel_at_period_end: z.boolean(),
  current_period_end: seconds.optional(),
  metadata: z.record(z.string(), z.string()),
  items: z.object({ data: z.array(item).min(1) }),
});
export type RenewalSubscription = z.infer<typeof renewalSubscriptionSchema>;
export type RenewalCandidate = {
  subscriptionId: string;
  customerId: string;
  created: number;
  periodEnd: number;
};
const chicago = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function chicagoDay(date: Date) {
  const parts = chicago.formatToParts(date);
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === name)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
export function chicagoDayOffset(day: string, days: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Expected a Chicago YYYY-MM-DD");
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
    throw new Error("Invalid Chicago day");
  if (!Number.isSafeInteger(days)) throw new Error("Expected calendar-day offset");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export function renewalDay(day: string) {
  return chicagoDayOffset(day, 15);
}
export function renewalRunDays(day: string) {
  return [0, -1, -2].map((offset) => chicagoDayOffset(day, offset));
}
export function renewalCandidate(
  raw: unknown,
  day: string,
  catalogue?: TenantCatalogue,
): RenewalCandidate | null {
  const target = renewalDay(day);
  const parsed = renewalSubscriptionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const sub = parsed.data;
  if (
    !["trialing", "active", "past_due"].includes(sub.status) ||
    sub.cancel_at_period_end ||
    !isEggheadSubscription(sub, sub.metadata, catalogue)
  )
    return null;
  if (
    !sub.items.data.every(
      (entry) =>
        entry.price.recurring?.interval === "year" && entry.price.recurring.interval_count === 1,
    )
  )
    return null;
  const ends = sub.items.data.map((entry) => entry.current_period_end ?? sub.current_period_end);
  const end = ends[0];
  if (
    end === undefined ||
    !ends.every((value) => value === end) ||
    chicagoDay(new Date(end * 1000)) !== target
  )
    return null;
  return {
    subscriptionId: sub.id,
    customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    created: sub.created,
    periodEnd: end,
  };
}
