import { z } from "zod";

export interface ShadowStripeReader {
  retrieve(
    resource: "subscriptions" | "customers" | "invoices" | "charges" | "products",
    id: string,
  ): Promise<unknown>;
  /** Every status, unless the filter names one. `expand` is a Stripe expand path. */
  subscriptions(customer?: string, filter?: { status: string; expand: string }): Promise<unknown[]>;
  /** Every kind of event, unless one is named. */
  events(from: number, to: number, type?: string): AsyncIterable<unknown>;
}

const pageSchema = z.object({
  data: z.array(z.unknown()),
  has_more: z.boolean(),
});
const cursorSchema = z.object({ id: z.string().min(1) });
const stripeOrigin = "https://api.stripe.com";
const projectionPath =
  /^\/v1\/(?:subscriptions(?:\/[A-Za-z0-9_-]+)?|(?:customers|products|invoices|charges)\/[A-Za-z0-9_-]+)$/;

export class ShadowStripeScopeError extends Error {
  constructor() {
    super("Request outside the Stripe shadow read scope");
  }
}

export function scopedStripeFetch(
  request: typeof fetch,
  mode: "events" | "projection",
): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? URL.parse(input) : null;
    if (
      !url ||
      url.origin !== stripeOrigin ||
      url.username ||
      url.password ||
      url.hash ||
      init?.method !== "GET" ||
      init.redirect !== "error" ||
      init.body != null ||
      (url.pathname !== "/v1/events" &&
        (mode !== "projection" || !projectionPath.test(url.pathname)))
    )
      throw new ShadowStripeScopeError();
    return request(url.href, init);
  };
}

/** Only Events listing and the reads needed by shadow projection can reach Stripe. */
export function createShadowStripeReader(
  key: string,
  request: typeof fetch = fetch,
  mode: "events" | "projection" = "projection",
): ShadowStripeReader {
  const send = scopedStripeFetch(request, mode);
  const get = async (path: string, params = new URLSearchParams()): Promise<unknown> => {
    const response = await send(`${stripeOrigin}/v1/${path}?${params}`, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
      cache: "no-store",
    });
    // Never surface Stripe's response body: it can contain customer data.
    if (!response.ok) throw new Error("Shadow Stripe read failed");
    return response.json();
  };
  async function* pages(
    path: string,
    query: Record<string, string>,
    after?: string,
  ): AsyncGenerator<unknown, void, unknown> {
    const params = new URLSearchParams({
      ...query,
      limit: "100",
      ...(after ? { starting_after: after } : {}),
    });
    const page = pageSchema.parse(await get(path, params));
    yield* page.data;
    if (!page.has_more) return;
    const cursor = cursorSchema.safeParse(page.data.at(-1));
    if (!cursor.success || cursor.data.id === after)
      throw new Error("Shadow Stripe pagination made no progress");
    // The next request depends on this page's cursor; delegate lazily, not in parallel.
    yield* pages(path, query, cursor.data.id);
  }
  return {
    retrieve: (resource, id) => get(`${resource}/${encodeURIComponent(id)}`),
    subscriptions: async (customer, filter) => {
      const result: unknown[] = [];
      for await (const subscription of pages("subscriptions", {
        ...(customer ? { customer } : {}),
        status: filter?.status ?? "all",
        ...(filter ? { "expand[]": filter.expand } : {}),
      }))
        result.push(subscription);
      return result;
    },
    events: (from, to, type) =>
      pages("events", {
        "created[gte]": String(from),
        "created[lt]": String(to),
        ...(type ? { type } : {}),
      }),
  };
}

export function createShadowStripeEventsReader(
  key: string,
  request: typeof fetch,
): Pick<ShadowStripeReader, "events"> {
  const reader = createShadowStripeReader(key, request, "events");
  return { events: (from, to) => reader.events(from, to) };
}
