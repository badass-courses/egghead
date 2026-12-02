import { z } from "zod";

const reference = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const idOf = (value: z.infer<typeof reference>) => (typeof value === "string" ? value : value?.id);
const line = z.object({
  id: z.string().optional(),
  type: z.string(),
  subscription: reference,
  proration: z.boolean(),
  period: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }),
});
const lines = z.object({ has_more: z.boolean(), data: z.array(line) });
const invoice = z.object({
  id: z.string(),
  subscription: reference,
  status: z.string().nullable(),
  paid: z.boolean(),
  lines,
});
const invoices = z.object({ has_more: z.boolean(), data: z.array(invoice) });

/** Independent comparator input: raw GET responses, never handler decisions,
 * receipts or the runtime lineage reader's result. Kept only in private memory.
 */
export class ReplayLineageFacts {
  private readonly pages = new Map<string, Map<string, z.infer<typeof invoices>>>();
  private readonly linePages = new Map<string, Map<string, z.infer<typeof lines>>>();
  record(url: URL, raw: unknown) {
    if (url.origin !== "https://api.stripe.com")
      throw new Error("Replay lineage response outside provider");
    if (url.pathname === "/v1/invoices") {
      const subscription = url.searchParams.get("subscription");
      if (!subscription) throw new Error("Replay lineage response missing scope");
      const pages = this.pages.get(subscription) ?? new Map();
      pages.set(url.searchParams.get("starting_after") ?? "", invoices.parse(raw));
      this.pages.set(subscription, pages);
      return;
    }
    const matched = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(url.pathname);
    if (!matched?.[1]) throw new Error("Replay lineage response outside invoice scope");
    const pages = this.linePages.get(decodeURIComponent(matched[1])) ?? new Map();
    pages.set(url.searchParams.get("starting_after") ?? "", lines.parse(raw));
    this.linePages.set(decodeURIComponent(matched[1]), pages);
  }
  previousPeriodStart(subscription: string, currentStart: number | null): number | null {
    if (currentStart === null) return null;
    const pages = this.pages.get(subscription),
      all: z.infer<typeof invoice>[] = [];
    let cursor = "";
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(cursor)) return null;
      visited.add(cursor);
      const page = pages?.get(cursor);
      if (!page) return null;
      all.push(...page.data);
      if (!page.has_more) break;
      const next = page.data.at(-1)?.id;
      if (!next) return null;
      cursor = next;
    }
    const candidates = new Set<number>();
    for (const item of all) {
      if (idOf(item.subscription) !== subscription || item.status !== "paid" || !item.paid)
        continue;
      const complete = [...item.lines.data];
      let more = item.lines.has_more;
      const seen = new Set<string>();
      while (more) {
        const lineCursor = complete.at(-1)?.id;
        if (!lineCursor || seen.has(lineCursor)) return null;
        seen.add(lineCursor);
        const page = this.linePages.get(item.id)?.get(lineCursor);
        if (!page) return null;
        complete.push(...page.data);
        more = page.has_more;
      }
      for (const value of complete) {
        if (
          value.type === "subscription" &&
          idOf(value.subscription) === subscription &&
          !value.proration &&
          value.period.end === currentStart &&
          value.period.start < currentStart
        )
          candidates.add(value.period.start);
      }
    }
    if (candidates.size !== 1) return null;
    for (const candidate of candidates) return candidate;
    return null;
  }
}
