import { z } from "zod";

export type TeamPeriodEvidence =
  | { kind: "proved"; previousPeriodStart: number }
  | { kind: "refused"; reason: "team_period_lineage_missing" | "team_period_lineage_ambiguous" };
export type TeamPeriodReader = (
  subscriptionId: string,
  currentPeriodStart: number,
) => Promise<TeamPeriodEvidence>;

const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const referenceId = (value: z.infer<typeof reference>) =>
  typeof value === "string" ? value : value?.id;
const pageSchema = z.object({
  has_more: z.boolean(),
  data: z.array(
    z.object({
      id: z.string().min(1),
      subscription: reference,
      lines: z.object({
        has_more: z.boolean(),
        data: z.array(
          z.object({
            type: z.string(),
            subscription: reference,
            proration: z.boolean(),
            period: z.object({
              start: z.number().int().nonnegative(),
              end: z.number().int().positive(),
            }),
          }),
        ),
      }),
    }),
  ),
});

/** Per-request GET-only billing lineage. No calendar subtraction, customer
 * mutation, upcoming-invoice synthesis or Rails dependency. The caller supplies
 * the same bounded request function as its other locked Stripe reads.
 */
export function createTeamPeriodReader(key: string, request: typeof fetch): TeamPeriodReader {
  const cache = new Map<string, Promise<TeamPeriodEvidence>>();
  const read = async (
    subscriptionId: string,
    currentPeriodStart: number,
  ): Promise<TeamPeriodEvidence> => {
    if (!Number.isSafeInteger(currentPeriodStart) || currentPeriodStart <= 0)
      throw new Error("Fresh team period start missing");
    const readPage = async (after?: string): Promise<TeamPeriodEvidence> => {
      const query = new URLSearchParams({
        subscription: subscriptionId,
        limit: "100",
        ...(after ? { starting_after: after } : {}),
      });
      const response = await request(`https://api.stripe.com/v1/invoices?${query}`, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
      });
      if (!response.ok) throw new Error("Team period Stripe read failed");
      const page = pageSchema.parse(await response.json());
      const starts = new Set<number>();
      for (const invoice of page.data) {
        if (referenceId(invoice.subscription) !== subscriptionId) continue;
        // An incomplete invoice cannot establish a unique previous period.
        if (invoice.lines.has_more)
          return { kind: "refused", reason: "team_period_lineage_missing" };
        for (const line of invoice.lines.data)
          if (
            line.type === "subscription" &&
            referenceId(line.subscription) === subscriptionId &&
            !line.proration &&
            line.period.end === currentPeriodStart &&
            line.period.start < line.period.end
          )
            starts.add(line.period.start);
      }
      if (starts.size > 1) return { kind: "refused", reason: "team_period_lineage_ambiguous" };
      for (const previousPeriodStart of starts) return { kind: "proved", previousPeriodStart };
      if (!page.has_more) return { kind: "refused", reason: "team_period_lineage_missing" };
      const next = page.data.at(-1)?.id;
      if (!next || next === after) throw new Error("Team period pagination made no progress");
      // Cursor dependency is serial, not a parallel fan-out. The per-request
      // deadline bounds this recursion in the production caller.
      return readPage(next);
    };
    return readPage();
  };
  return (subscriptionId, currentPeriodStart) => {
    const identity = JSON.stringify([subscriptionId, currentPeriodStart]);
    let evidence = cache.get(identity);
    if (!evidence) {
      evidence = read(subscriptionId, currentPeriodStart);
      cache.set(identity, evidence);
    }
    return evidence;
  };
}
