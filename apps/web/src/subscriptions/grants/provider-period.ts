import { z } from "zod";

const item = z
  .object({
    current_period_start: z.number().nullish(),
    current_period_end: z.number().optional(),
    quantity: z.number().int().nonnegative().nullish(),
  })
  .passthrough();
const subscription = z
  .object({
    current_period_start: z.number().nullish(),
    current_period_end: z.number().optional(),
    items: z.object({ data: z.array(item) }).optional(),
  })
  .passthrough();

/** For grants, and for showing a plan from the old site: an old team can have no
 * seats left. That must not widen the shared production subscription/billing
 * readers' positive-quantity contract.
 */
export function getGrantPeriodEnd(raw: unknown) {
  const parsed = subscription.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.current_period_end !== undefined) return parsed.data.current_period_end;
  const values = (parsed.data.items?.data ?? []).flatMap((value) =>
    value.current_period_end === undefined ? [] : [value.current_period_end],
  );
  return values.length ? Math.max(...values) : null;
}
export function getGrantPeriodStart(raw: unknown) {
  const parsed = subscription.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.current_period_start != null) return parsed.data.current_period_start;
  const starts = new Set(
    (parsed.data.items?.data ?? []).flatMap((value) =>
      value.current_period_start == null ? [] : [value.current_period_start],
    ),
  );
  if (starts.size !== 1) return null;
  for (const start of starts) return start;
  return null;
}
