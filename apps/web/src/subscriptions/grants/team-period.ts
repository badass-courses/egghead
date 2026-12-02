import { z } from "zod";
import { mapInOrder } from "./in-order";

export const MAX_TEAM_PERIOD_PAGES = 5;
export type TeamPeriodEvidence =
  | { kind: "proved"; previousPeriodStart: number }
  | {
      kind: "refused";
      reason:
        | "team_period_lineage_missing"
        | "team_period_lineage_ambiguous"
        | "team_period_lineage_limit";
    };
export type TeamPeriodReader = (
  subscriptionId: string,
  currentPeriodStart: number,
) => Promise<TeamPeriodEvidence>;
const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const referenceId = (value: z.infer<typeof reference>) =>
  typeof value === "string" ? value : value?.id;
const lineSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  subscription: reference,
  proration: z.boolean(),
  period: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }),
});
const linePageSchema = z.object({ has_more: z.boolean(), data: z.array(lineSchema) });
const pageSchema = z.object({
  has_more: z.boolean(),
  data: z.array(
    z.object({
      id: z.string().min(1),
      subscription: reference,
      status: z.string().nullable(),
      paid: z.boolean(),
      lines: z.object({
        has_more: z.boolean(),
        data: z.array(lineSchema),
      }),
    }),
  ),
});

/** Bounded GET-only preflight, before the SQL transaction. Paid historical
 * subscription lines prove the prior period, not previews, voids or calendar
 * arithmetic. Overflowing embedded line lists are paged before inspecting later
 * invoices. Each list has a finite page cap; partial history never proves a period.
 */
export function createTeamPeriodReader(key: string, request: typeof fetch): TeamPeriodReader {
  const cache = new Map<string, Promise<TeamPeriodEvidence>>();
  const read = async (
    subscriptionId: string,
    currentPeriodStart: number,
  ): Promise<TeamPeriodEvidence> => {
    if (!Number.isSafeInteger(currentPeriodStart) || currentPeriodStart <= 0)
      throw new Error("Fresh team period start missing");
    const starts = new Set<number>();
    const cursors = new Set<string>();
    const completeLines = async (
      invoiceId: string,
      page: z.infer<typeof linePageSchema>,
      number: number,
      seen: Set<string>,
    ): Promise<Array<z.infer<typeof lineSchema>> | null> => {
      if (!page.has_more) return page.data;
      if (number >= MAX_TEAM_PERIOD_PAGES) return null;
      const cursor = page.data.at(-1)?.id;
      if (!cursor || seen.has(cursor))
        throw new Error("Team invoice line pagination made no progress");
      seen.add(cursor);
      const query = new URLSearchParams({ limit: "100", starting_after: cursor });
      const response = await request(
        `https://api.stripe.com/v1/invoices/${encodeURIComponent(invoiceId)}/lines?${query}`,
        {
          method: "GET",
          redirect: "error",
          cache: "no-store",
          headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
        },
      );
      if (!response.ok) throw new Error("Team invoice line Stripe read failed");
      const rest = await completeLines(
        invoiceId,
        linePageSchema.parse(await response.json()),
        number + 1,
        seen,
      );
      return rest === null ? null : [...page.data, ...rest];
    };
    const readPage = async (pageNumber: number, after?: string): Promise<TeamPeriodEvidence> => {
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
      let capped = false;
      await mapInOrder(page.data, async (invoice) => {
        if (
          referenceId(invoice.subscription) !== subscriptionId ||
          invoice.status !== "paid" ||
          !invoice.paid
        )
          return;
        const lines = await completeLines(invoice.id, invoice.lines, 1, new Set());
        if (lines === null) {
          capped = true;
          return;
        }
        for (const line of lines)
          if (
            line.type === "subscription" &&
            referenceId(line.subscription) === subscriptionId &&
            !line.proration &&
            line.period.end === currentPeriodStart &&
            line.period.start < line.period.end
          )
            starts.add(line.period.start);
      });
      if (capped) return { kind: "refused", reason: "team_period_lineage_limit" };
      if (starts.size > 1) return { kind: "refused", reason: "team_period_lineage_ambiguous" };
      if (!page.has_more) {
        for (const previousPeriodStart of starts) return { kind: "proved", previousPeriodStart };
        return { kind: "refused", reason: "team_period_lineage_missing" };
      }
      if (pageNumber >= MAX_TEAM_PERIOD_PAGES)
        return { kind: "refused", reason: "team_period_lineage_limit" };
      const next = page.data.at(-1)?.id;
      if (!next || next === after || cursors.has(next))
        throw new Error("Team period pagination made no progress");
      cursors.add(next);
      return readPage(pageNumber + 1, next);
    };
    return readPage(1);
  };
  return (subscriptionId, currentPeriodStart) => {
    const identity = JSON.stringify([subscriptionId, currentPeriodStart]);
    const existing = cache.get(identity);
    if (existing) return existing;
    const pending = read(subscriptionId, currentPeriodStart);
    cache.set(identity, pending);
    const remove = () => {
      if (cache.get(identity) === pending) cache.delete(identity);
      return undefined;
    };
    // Keep only proved immutable billing lineage. Retry failures/refusals rather
    // than poisoning every later event in an offline catch-up/replay reader.
    void pending.then((value) => {
      if (value.kind === "refused") remove();
      return undefined;
    }, remove);
    return pending;
  };
}
