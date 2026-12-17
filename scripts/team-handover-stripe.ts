// Team seats S5 runner: its Stripe client (s5-runner-scoping.svx §1, §2 step 4).
//
// Scoped: GETs on the reads the runner's facts need, and ONE write, the
// customer's owner marker (`POST /v1/customers/:id` with the three
// `egghead_owner*` metadata keys and nothing else, under the machine's
// idempotency key). Any other request throws before it leaves.
//
// Stripe's response `Date` header is the time of every read and write
// (`landedAt`), so the machine compares Stripe time with Stripe time. A missing
// Date header is `landedAt: null`, never CourseBuilder's clock: the loop treats
// such a read as unreadable and leaves its watermark unset.
//
// Value-free: errors carry the HTTP status or a code, never Stripe's body,
// which can hold customer data.
import { z } from "zod";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import type {
  BillingInFlightStripe,
  StripeLister,
} from "../apps/web/src/subscriptions/ownership/billing-in-flight";
import type { MarkerWriteFailure } from "../apps/web/src/subscriptions/ownership/machine";
import {
  OWNER_GENERATION_METADATA_KEY,
  OWNER_METADATA_KEY,
  OWNER_TIMELINE_METADATA_KEY,
  readOwnerMarker,
} from "../apps/web/src/subscriptions/ownership/marker";
import {
  STRIPE_REQUEST_TIMEOUT_SECONDS,
  type LiveMarker,
  type WriteEffect,
  type WriteResponse,
} from "./team-handover-loop";

const ORIGIN = "https://api.stripe.com";
export const RUNNER_STRIPE_VERSION = "2024-06-20";
/** Lists longer than this many pages are incomplete facts: a hold, never a guess. */
export const MAX_LIST_PAGES = 5;
/**
 * The account-wide events read's bound (chunk 3 r1 item 15): 10 pages of 100.
 * Lockjaw measured a median 48 events an hour, p95 78 and a 7-day max of 234,
 * so this is about 4x the peak hour. Past it, `list-too-long`: fail closed.
 */
export const MAX_EVENT_PAGES = 10;
const PAGE_SIZE = 100;
const MARKER_KEYS: ReadonlySet<string> = new Set([
  OWNER_METADATA_KEY,
  OWNER_TIMELINE_METADATA_KEY,
  OWNER_GENERATION_METADATA_KEY,
]);

const READS = [
  /^\/v1\/customers\/cus_[A-Za-z0-9_]+$/,
  /^\/v1\/invoices\/in_[A-Za-z0-9_]+$/,
  // A renewal invoice's lines past its first page (4c r1 B1).
  /^\/v1\/invoices\/in_[A-Za-z0-9_]+\/lines$/,
  /^\/v1\/subscriptions\/sub_[A-Za-z0-9_]+$/,
  // What a dispute's or refund's event points at, to find its customer (item 11).
  /^\/v1\/charges\/(?:ch|py)_[A-Za-z0-9_]+$/,
  /^\/v1\/payment_intents\/pi_[A-Za-z0-9_]+$/,
  /^\/v1\/(?:subscriptions|invoices|invoiceitems|subscription_schedules|charges|disputes|refunds|events)$/,
  /^\/v1\/billing_portal\/configurations$/,
];
const WRITE = /^\/v1\/customers\/cus_[A-Za-z0-9_]+$/;

/** A request outside the runner's scope: a bug, never sent. */
export class RunnerStripeScopeError extends Error {
  constructor() {
    super("Request outside the handover runner's Stripe scope");
  }
}
/** A failed read. Value-free: the status or a code only. */
export class RunnerStripeReadError extends Error {
  constructor(readonly code: string) {
    super(`Stripe read failed: ${code}`);
  }
}

const pageSchema = z.object({ data: z.array(z.unknown()), has_more: z.boolean() });
/** An invoice whose embedded lines stop short of the end. */
const moreLines = z
  .object({
    id: z.string().regex(/^in_[A-Za-z0-9_]+$/),
    lines: z.object({ has_more: z.literal(true) }).passthrough(),
  })
  .passthrough();
const idSchema = z.object({ id: z.string().min(1) });
const customerSchema = z
  .object({
    id: z.string(),
    deleted: z.boolean().optional(),
    metadata: z.record(z.string(), z.string()).nullable().optional(),
  })
  .passthrough();
const eventSchema = z.object({
  /** The shared read dedupes by id (item 15). */
  id: z.string().regex(/^evt_[A-Za-z0-9_]+$/),
  created: z.number().int(),
  data: z.object({
    object: z
      .object({
        id: z.string().optional(),
        object: z.string().optional(),
        customer: z.unknown().optional(),
        charge: z.unknown().optional(),
        payment_intent: z.unknown().optional(),
      })
      .passthrough(),
    /** What changed: a detach clears `customer`, and names the old one here (PR 189 M7). */
    previous_attributes: z.object({ customer: z.unknown().optional() }).passthrough().optional(),
  }),
});

/**
 * Object types that always belong to a customer (PR 189 M7). One of these whose
 * event names no customer and no previous customer, and whose charge or payment
 * intent is missing or names nobody, can't be attributed, so the read fails
 * closed rather than skip it (r1 Sol B3). Objects that may legitimately have no
 * customer are not listed: a guest payment intent, a product, and the sources,
 * cards and bank accounts that single-use payments and Connect accounts leave
 * customer-less (r1 Opus residual 6). Those count when they name us and are
 * passed by otherwise, or every customer's read would fail.
 */
const CUSTOMER_OWNED: ReadonlySet<string> = new Set([
  "payment_method",
  "tax_id",
  "customer_balance_transaction",
  "subscription",
  "subscription_schedule",
  "invoice",
  "invoiceitem",
]);
const portalSchema = z.object({
  data: z.array(
    z.object({
      features: z.object({
        subscription_update: z.object({
          enabled: z.boolean(),
          products: z
            .array(z.object({ prices: z.array(z.string()) }).passthrough())
            .nullable()
            .optional(),
        }),
      }),
    }),
  ),
});

/** Stripe's `Date` header in epoch seconds; throws when missing or unparsable. */
function stripeTime(response: Response): number | null {
  const header = response.headers.get("date");
  const at = header === null ? Number.NaN : Date.parse(header);
  return Number.isFinite(at) ? Math.floor(at / 1000) : null;
}

function classify(status: number): MarkerWriteFailure {
  if (status === 409) return "key_in_use";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "client_error";
}

const customerOf = (object: { id?: string | undefined; customer?: unknown }) => {
  if (typeof object.customer === "string") return object.customer;
  if (typeof object.customer === "object" && object.customer !== null) {
    const id: unknown = Reflect.get(object.customer, "id");
    return typeof id === "string" ? id : null;
  }
  return null;
};

/**
 * The charge or payment intent an event's object points at when it names no
 * customer of its own (a dispute, a refund): its id, or null when it has none.
 */
const linkOf = (object: { charge?: unknown; payment_intent?: unknown }) => {
  for (const field of [object.charge, object.payment_intent]) {
    if (typeof field === "string") return field;
    if (typeof field === "object" && field !== null) {
      const id: unknown = Reflect.get(field, "id");
      if (typeof id === "string") return id;
    }
  }
  return null;
};
/**
 * A linked charge or payment intent must say whose it is (chunk 3 r2 item 11): a
 * customer id or object, or an explicit null for a guest charge, which is no
 * customer's. A missing field is a shape error, never "not ours".
 */
const linkedSchema = z
  .object({
    customer: z.union([z.string(), z.object({ id: z.string() }).passthrough(), z.null()]),
  })
  .passthrough();

export type RunnerStripe = ReturnType<typeof createRunnerStripe>;

export function createRunnerStripe(
  key: string,
  request: typeof fetch = fetch,
  timeoutMs = STRIPE_REQUEST_TIMEOUT_SECONDS * 1000,
) {
  const headers = { Authorization: `Bearer ${key}`, "Stripe-Version": RUNNER_STRIPE_VERSION };

  async function get(pathname: string, params: URLSearchParams = new URLSearchParams()) {
    if (!READS.some((allowed) => allowed.test(pathname))) throw new RunnerStripeScopeError();
    let response: Response;
    try {
      response = await request(`${ORIGIN}${pathname}?${params}`, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new RunnerStripeReadError("unreachable");
    }
    if (!response.ok) throw new RunnerStripeReadError(String(response.status));
    const at = stripeTime(response);
    return { json: (await response.json()) as unknown, at };
  }

  /** Every page of a list, or a throw when it runs past `maxPages`. */
  async function all(
    pathname: string,
    query: Record<string, string>,
    maxPages = MAX_LIST_PAGES,
    after: string | null = null,
    pages = 0,
  ): Promise<unknown[]> {
    const params = new URLSearchParams({ ...query, limit: String(PAGE_SIZE) });
    if (after) params.set("starting_after", after);
    const page = pageSchema.parse((await get(pathname, params)).json);
    if (!page.has_more) return page.data;
    if (pages + 1 >= maxPages) throw new RunnerStripeReadError("list-too-long");
    const last = idSchema.parse(page.data.at(-1));
    return [...page.data, ...(await all(pathname, query, maxPages, last.id, pages + 1))];
  }

  type SeenEvent = {
    readonly id: string;
    readonly created: number;
    readonly object: z.infer<typeof eventSchema>["data"]["object"];
    /** `data.previous_attributes.customer`, as an id, or null (M7). */
    readonly previousCustomer: string | null;
  };
  /**
   * The account-wide events read (item 15): every call reads its whole window
   * [since, now] again, bounded at MAX_EVENT_PAGES. Nothing establishes that
   * Stripe makes events visible in `created` order, so a cursor from the newest
   * seen could miss a late event in an earlier second (final r1 D1): a read
   * never narrows its window. Deduped by id, in case a page boundary repeats one.
   */
  async function readEvents(since: number): Promise<readonly SeenEvent[]> {
    const read = await all("/v1/events", { "created[gte]": String(since) }, MAX_EVENT_PAGES);
    const byId = new Map<string, SeenEvent>();
    for (const raw of read) {
      const event = eventSchema.safeParse(raw);
      if (!event.success) throw new RunnerStripeReadError("event-shape");
      byId.set(event.data.id, {
        id: event.data.id,
        created: event.data.created,
        object: event.data.data.object,
        previousCustomer: customerOf(event.data.data.previous_attributes ?? {}),
      });
    }
    return [...byId.values()];
  }

  /**
   * Charge and payment-intent customers that resolved, kept for the run: a
   * customer never changes once set. One that resolved to no customer is not
   * kept, and is read again on the next call (PR 189 M6).
   */
  const linkedCustomers = new Map<string, string>();
  async function customerOfLink(link: string): Promise<string | null> {
    const pathname = /^(?:ch|py)_[A-Za-z0-9_]+$/.test(link)
      ? `/v1/charges/${link}`
      : /^pi_[A-Za-z0-9_]+$/.test(link)
        ? `/v1/payment_intents/${link}`
        : null;
    if (pathname === null) throw new RunnerStripeReadError("event-link-unreadable");
    const linked = linkedSchema.safeParse((await get(pathname)).json);
    if (!linked.success) throw new RunnerStripeReadError("event-link-shape");
    return customerOf(linked.data);
  }

  const lister = (pathname: string): StripeLister => ({
    list: async (params) => {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(params))
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
          query.set(name, String(value));
      return pageSchema.parse((await get(pathname, query)).json);
    },
  });

  return {
    /** The live customer marker and Stripe's time for the read. */
    async readLive(customerId: string): Promise<LiveMarker> {
      const { json, at } = await get(`/v1/customers/${customerId}`);
      const customer = customerSchema.parse(json);
      if (customer.deleted === true || customer.id !== customerId)
        throw new RunnerStripeReadError("customer-unavailable");
      return { marker: readOwnerMarker(customer.metadata ?? {}), landedAt: at };
    },

    /** The raw customer, for the canary facts (discount). */
    async customer(customerId: string): Promise<unknown> {
      return (await get(`/v1/customers/${customerId}`)).json;
    },

    /** One subscription, for the candidate list's Stripe customer. */
    async subscription(subscriptionId: string): Promise<unknown> {
      return (await get(`/v1/subscriptions/${subscriptionId}`)).json;
    },

    /** Every subscription on the customer, ended ones included. */
    subscriptions(customerId: string): Promise<unknown[]> {
      return all("/v1/subscriptions", { customer: customerId, status: "all" });
    },

    /**
     * The newest event about this customer since `since` (epoch seconds), or
     * null. Events have no customer filter: the window is read whole and kept
     * short by the caller. An event counts when its object is the customer,
     * names it, or (item 11) names no customer but points at a charge or
     * payment intent that does, as a dispute or refund does. A link that won't
     * resolve throws: unreadable, never quiet.
     */
    async lastEventAt(customerId: string, since: number): Promise<number | null> {
      const events = await readEvents(since);
      type Seen = (typeof events)[number];
      // The object's customer, or the one a detach cleared (M7).
      const named = (event: Seen) => customerOf(event.object) ?? event.previousCustomer;
      const linkFor = (event: Seen) =>
        named(event) === null && event.object.id !== customerId ? linkOf(event.object) : null;
      const links = [...new Set(events.flatMap((event) => linkFor(event) ?? []))];
      const resolved = new Map<string, string | null>();
      await mapInOrder(links, async (link) => {
        const customer = linkedCustomers.get(link) ?? (await customerOfLink(link));
        if (customer !== null) linkedCustomers.set(link, customer);
        resolved.set(link, customer);
      });
      // A customer-owned object nobody can be named for, by itself or through its
      // link: unreadable, never quiet (M7, r1 Sol B3).
      const attributed = (event: Seen) => {
        const link = linkFor(event);
        return named(event) !== null || (link !== null && (resolved.get(link) ?? null) !== null);
      };
      if (
        events.some((event) => CUSTOMER_OWNED.has(event.object.object ?? "") && !attributed(event))
      )
        throw new RunnerStripeReadError("event-unattributable");
      const times = events.flatMap((event) => {
        const link = linkFor(event);
        const ours =
          event.object.id === customerId ||
          named(event) === customerId ||
          (link !== null && resolved.get(link) === customerId);
        return ours ? [event.created] : [];
      });
      return times.length > 0 ? Math.max(...times) : null;
    },

    /**
     * A subscription's paid invoices created since `since` (epoch seconds), raw
     * (chunk 4c), each with every line: one whose lines run on is paged to the
     * end, within MAX_LIST_PAGES, or the read throws (4c r1 B1).
     */
    async paidInvoicesSince(subscriptionId: string, since: number): Promise<unknown[]> {
      const invoices = await all("/v1/invoices", {
        subscription: subscriptionId,
        status: "paid",
        "created[gte]": String(since),
      });
      return Promise.all(
        invoices.map(async (raw) => {
          const invoice = moreLines.safeParse(raw);
          if (!invoice.success) return raw;
          const data = await all(`/v1/invoices/${invoice.data.id}/lines`, {});
          // Zod's parse is already a copy: complete its lines in place.
          return Object.assign(invoice.data, {
            lines: Object.assign(invoice.data.lines, { has_more: false, data }),
          });
        }),
      );
    },

    async invoiceStatus(invoiceId: string): Promise<string | null> {
      const { json } = await get(`/v1/invoices/${invoiceId}`);
      const status: unknown = typeof json === "object" && json ? Reflect.get(json, "status") : null;
      return typeof status === "string" ? status : null;
    },

    /** Price ids the default portal configuration lets a customer switch to. */
    async defaultPortalPrices(): Promise<ReadonlySet<string>> {
      const { json } = await get(
        "/v1/billing_portal/configurations",
        new URLSearchParams({ is_default: "true", limit: "1" }),
      );
      const [config] = portalSchema.parse(json).data;
      const update = config?.features.subscription_update;
      if (!update?.enabled) return new Set();
      return new Set((update.products ?? []).flatMap((product) => product.prices));
    },

    billing: {
      invoices: lister("/v1/invoices"),
      invoiceItems: lister("/v1/invoiceitems"),
      subscriptionSchedules: lister("/v1/subscription_schedules"),
      charges: lister("/v1/charges"),
      disputes: lister("/v1/disputes"),
      refunds: lister("/v1/refunds"),
    } satisfies BillingInFlightStripe,

    /**
     * The one write: the owner marker, with the machine's idempotency key. Only
     * the three marker keys are sent. A throw or abort is an unknown outcome
     * (`timeout`): the loop reads the marker back before deciding.
     */
    async writeMarker(effect: WriteEffect): Promise<WriteResponse> {
      const pathname = `/v1/customers/${effect.customerId}`;
      const keys = Object.keys(effect.metadata);
      if (!WRITE.test(pathname) || keys.length === 0 || keys.some((k) => !MARKER_KEYS.has(k)))
        throw new RunnerStripeScopeError();
      const body = new URLSearchParams();
      for (const name of keys.toSorted())
        body.set(`metadata[${name}]`, effect.metadata[name] ?? "");
      let response: Response;
      try {
        response = await request(`${ORIGIN}${pathname}`, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          headers: {
            ...headers,
            "Content-Type": "application/x-www-form-urlencoded",
            "Idempotency-Key": effect.idempotencyKey,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { status: "failed", failure: "timeout", error: "no-response" };
      }
      if (!response.ok)
        return {
          status: "failed",
          failure: classify(response.status),
          error: String(response.status),
        };
      try {
        const customer = customerSchema.parse(await response.json());
        return {
          status: "ok",
          marker: readOwnerMarker(customer.metadata ?? {}),
          landedAt: stripeTime(response),
        };
      } catch {
        // Applied, but the answer is unreadable: unknown, so it is read back.
        return { status: "failed", failure: "timeout", error: "unreadable-response" };
      }
    },
  };
}
