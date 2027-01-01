import { z } from "zod";
import { performance } from "node:perf_hooks";
import { suppressionHmac, normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { sequence } from "./erasure-cb-sequence";
import { date } from "./erasure-cb-date";
import { refuse, errorCode } from "./erasure-cb-evidence";
import { canHaveEarlierPayment, type EarlierCharge } from "./erasure-cb-earlier-payment";
import { readsOpenDisputes } from "./erasure-cb-preaxiom";
export function isRunLevelStripeFailure(error: unknown) {
  const code = errorCode(error);
  return (
    [
      "STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED",
      "STRIPE_GUEST_SHAPE_INVALID",
      "SUPPORT_FAULT_WRITE_FAILED",
    ].includes(code) || /^STRIPE_READ_FAILED_HTTP_(?:401|403|5\d{2})$/.test(code)
  );
}
import type { RailsFacts, StripeEvidence } from "./erasure-cb-model";

export type BillingFault = {
  prefix: string;
  kind:
    | "live_subscription"
    | "charge_after_erasure"
    | "charge_time_unknown"
    | "charge_origin_unresolved";
};
export type BillingIdentity = {
  id: string;
  hmac: string;
  emails: string[];
  customerIds: string[];
  coverageGaps?: string[];
  subscriptionIds?: string[];
  checkoutChargeIds?: string[];
  /** A purchase here or in Rails from the last year that wasn't refunded. */
  hasRecentPurchase?: boolean;
  rails: RailsFacts | undefined;
};
const customerPage = z.object({
  data: z.array(z.object({ id: z.string(), email: z.string().nullable().optional() })),
  has_more: z.boolean(),
});
const customerSearchPage = customerPage.extend({ next_page: z.string().nullable().optional() });
const subRecord = z.object({ id: z.string(), created: z.number(), status: z.string() });
const subPage = z.object({
  data: z.array(subRecord),
  has_more: z.boolean(),
});
const chargeRecord = z.object({
  id: z.string(),
  created: z.number(),
  paid: z.boolean(),
  status: z.string().optional(),
  captured: z.boolean().optional(),
  refunded: z.boolean(),
  amount_refunded: z.number().optional(),
  amount: z.number().optional(),
  customer: z.string().nullable().optional(),
  billing_details: z.object({ email: z.string().nullable() }).optional(),
  receipt_email: z.string().nullable().optional(),
  invoice: z
    .union([
      z.string(),
      z.object({ subscription: z.string().nullable(), billing_reason: z.string().nullable() }),
    ])
    .nullable()
    .optional(),
});
const chargePage = z.object({ data: z.array(chargeRecord), has_more: z.boolean() });
const liveStates = new Set(["active", "trialing", "past_due", "unpaid"]);

type Charge = z.infer<typeof chargeRecord>;
/** Not over yet: a bank debit on its way, or a card payment nobody has captured.
 * A state that wasn't read, or that this code doesn't know, isn't over either. */
const isInFlight = (charge: Charge): boolean =>
  charge.status !== "failed" &&
  !(charge.status === "succeeded" && (charge.captured === true || charge.refunded));
/** A payment attempt that ended, or that needs the person to start again. */
const idlePaymentIntents = new Set([
  "succeeded",
  "canceled",
  "requires_payment_method",
  "requires_confirmation",
]);
const paymentPage = z.object({
  data: z.array(z.object({ id: z.string(), status: z.string().nullable() })),
  has_more: z.boolean(),
});
/** The deletion's time, read as the rules read it. NaN without one. */
const deletionTime = (identity: BillingIdentity): number => date(identity.rails?.erasureAt) ?? NaN;
type GuestFailureCause =
  | { code: "timeout" | "network" | "pagination_invalid" | "other" }
  | { code: "http"; status: number };
export type GuestScanFailure = GuestFailureCause & {
  pagesRead: number;
  elapsedMs: number;
  failingPageMs: number;
};
const guestTimeoutCodes = new Set([
  "HTTP_READ_TIMEOUT",
  "OPERATION_ABORTED",
  "IO_ETIMEDOUT",
  "IO_UND_ERR_CONNECT_TIMEOUT",
  "IO_UND_ERR_HEADERS_TIMEOUT",
  "IO_UND_ERR_BODY_TIMEOUT",
]);
const guestNetworkCodes = new Set([
  "IO_ECONNRESET",
  "IO_ECONNREFUSED",
  "IO_EPIPE",
  "IO_ENETUNREACH",
  "IO_EHOSTUNREACH",
  "IO_EAI_AGAIN",
  "IO_ENOTFOUND",
  "IO_UND_ERR_SOCKET",
]);
function guestFailureCause(error: unknown): GuestFailureCause {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    const code = errorCode(current);
    if (guestTimeoutCodes.has(code)) return { code: "timeout" };
    if (guestNetworkCodes.has(code)) return { code: "network" };
    if (code === "STRIPE_PAGINATION_INVALID") return { code: "pagination_invalid" };
    const status = /^STRIPE_READ_FAILED_HTTP_([45]\d{2})$/.exec(code)?.[1];
    if (status) return { code: "http", status: Number(status) };
    if (current === null || typeof current !== "object" || !("cause" in current)) break;
    current = current.cause;
  }
  return { code: "other" };
}
function transientGuestFailure(cause: GuestFailureCause): boolean {
  return (
    cause.code === "timeout" ||
    cause.code === "network" ||
    (cause.code === "http" && cause.status >= 500)
  );
}
const hasUnknownShape = (error: unknown): boolean =>
  ["BOUNDARY_DATA_INVALID", "JSON_INVALID"].includes(errorCode(error));
/** A guest page that can't be read because of a 5xx only leaves the charges unchecked. */
const stopsTheRun = (error: unknown): boolean =>
  hasUnknownShape(error) ||
  (isRunLevelStripeFailure(error) && !transientGuestFailure(guestFailureCause(error)));
// initial --full--> ready(cursor); ready --delta--> ready(cursor).
// Page retries keep the cursor; exhausted failure is terminal unavailable.
export type GuestLedger = {
  state:
    | { kind: "initial" }
    | { kind: "ready"; cursorSeconds: number }
    | { kind: "unavailable"; failure: GuestScanFailure };
  owners: Map<string, Set<string>>;
  matches: Map<string, Charge[]>;
  knownCustomers: Map<string, Set<string>>;
  seen: Set<string>;
  unattributedPaidCharges: number;
  /** Ids of pending charges without an address, until a later scan reads one again and it
   * has settled, failed or got an address. */
  unattributedPendingCharges: Set<string>;
  fullScans: number;
  deltaScans: number;
  fullScanMs: number;
  maxPageMs: number;
  customerReadMs: Map<string, number>;
  disputeScanMs: number;
};
export function createGuestLedger(): GuestLedger {
  return {
    state: { kind: "initial" },
    owners: new Map(),
    matches: new Map(),
    knownCustomers: new Map(),
    seen: new Set(),
    unattributedPaidCharges: 0,
    unattributedPendingCharges: new Set(),
    fullScans: 0,
    deltaScans: 0,
    fullScanMs: 0,
    maxPageMs: 0,
    customerReadMs: new Map(),
    disputeScanMs: 0,
  };
}

export function guestLedgerDiagnostics(ledger: GuestLedger) {
  return {
    guestFullScans: ledger.fullScans,
    guestDeltaScans: ledger.deltaScans,
    guestFullScanMs: ledger.fullScanMs,
    guestMaxPageMs: ledger.maxPageMs,
    guestCursorSeconds: ledger.state.kind === "ready" ? ledger.state.cursorSeconds : null,
    guestFailure: ledger.state.kind === "unavailable" ? ledger.state.failure : null,
    unattributedPaidGuestCharges:
      ledger.state.kind === "ready" ? ledger.unattributedPaidCharges : null,
    unattributedPendingGuestCharges:
      ledger.state.kind === "ready" ? ledger.unattributedPendingCharges.size : null,
  };
}

export async function readStripe(input: {
  key: string;
  hmacKey: string;
  identities: BillingIdentity[];
  asOf: number;
  onFault: (fault: BillingFault) => void;
  http?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  guestLedger?: GuestLedger;
  /** How many stretches of time the first guest scan reads side by side. */
  guestWindows?: number;
}): Promise<StripeEvidence> {
  const windows = input.guestWindows ?? 1;
  if (!Number.isInteger(windows) || windows < 1) refuse("INVALID_GUEST_WINDOWS");
  const http = input.http ?? fetch;
  const wait =
    input.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const get = async (pathname: string, params: URLSearchParams, attempt = 0): Promise<unknown> => {
    const response = await http(`https://api.stripe.com/v1/${pathname}?${params}`, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${input.key}`, "Stripe-Version": "2024-06-20" },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 429 && attempt < 4) {
      const retry = Number(response.headers.get("retry-after"));
      await wait(
        Math.max(250 * 2 ** attempt, Number.isFinite(retry) ? Math.min(30000, retry * 1000) : 0),
      );
      return get(pathname, params, attempt + 1);
    }
    if (!response.ok)
      refuse(
        response.status === 429
          ? "STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED"
          : `STRIPE_READ_FAILED_HTTP_${response.status}`,
      );
    return response.json();
  };

  const evidence: StripeEvidence = new Map();
  const ledger = input.guestLedger ?? createGuestLedger(),
    refresh = ledger.state.kind !== "initial";
  await sequence(input.identities, (identity) =>
    sequence(identity.emails, async (email) => {
      const digest = await suppressionHmac(email, input.hmacKey),
        owners = ledger.owners.get(digest) ?? new Set<string>();
      owners.add(identity.id);
      ledger.owners.set(digest, owners);
    }),
  );
  if (input.identities.length && ledger.state.kind !== "unavailable") {
    const start = performance.now(),
      cursorSeconds = Math.floor(Date.now() / 1000);
    const since =
      ledger.state.kind === "ready"
        ? ledger.state.cursorSeconds
        : Math.floor(
            Math.min(
              input.asOf - 365 * 86400000,
              ...input.identities.map((identity) => {
                const at = deletionTime(identity);
                return Number.isFinite(at) ? at : input.asOf;
              }),
            ) / 1000,
          );
    if (refresh) ledger.deltaScans++;
    else ledger.fullScans++;
    let pagesRead = 0;
    // A charge keeps its date, so it is in exactly one stretch. The last one has no end:
    // what is paid while we read belongs to it.
    type Stretch = { from: number; until?: number; pageStarted: number };
    const count = refresh ? 1 : windows;
    const length = Math.ceil((cursorSeconds - since) / count);
    const stretches: Stretch[] =
      length < 1
        ? [{ from: since, pageStarted: start }]
        : Array.from({ length: count }, (_, index) => ({
            from: since + index * length,
            ...(index + 1 < count ? { until: since + (index + 1) * length } : {}),
            pageStarted: start,
          }));
    // The first failure stops the others at their next page. It is also the one that
    // counts, unless a request still under way fails in a way that has to stop the run.
    let failed: { error: unknown; pageMs: number; stopsRun: boolean } | undefined;
    const guestPage = async (
      stretch: Stretch,
      params: URLSearchParams,
      attempt = 0,
    ): Promise<z.infer<typeof chargePage>> => {
      const pageStarted = performance.now();
      stretch.pageStarted = pageStarted;
      let outcome:
        | { kind: "page"; page: z.infer<typeof chargePage> }
        | { kind: "failure"; error: unknown };
      try {
        outcome = { kind: "page", page: chargePage.parse(await get("charges", params)) };
      } catch (error) {
        outcome = { kind: "failure", error };
      } finally {
        ledger.maxPageMs = Math.max(ledger.maxPageMs, performance.now() - pageStarted);
      }
      if (outcome.kind === "page") return outcome.page;
      if (attempt < 3 && transientGuestFailure(guestFailureCause(outcome.error))) {
        await wait(250 * 2 ** attempt);
        return guestPage(stretch, params, attempt + 1);
      }
      throw outcome.error;
    };
    try {
      const pages = async (stretch: Stretch, cursor: string): Promise<void> => {
        if (failed) return;
        const { from, until } = stretch;
        const params = new URLSearchParams({
          limit: "100",
          "created[gte]": String(from),
          ...(until === undefined ? {} : { "created[lt]": String(until) }),
          "expand[]": "data.invoice",
        });
        if (cursor) params.set("starting_after", cursor);
        const page = await guestPage(stretch, params);
        await sequence(page.data, async (charge) => {
          if (charge.created < from || charge.customer) return;
          if (ledger.seen.has(charge.id)) {
            // Scans overlap, and a pending charge can settle in between. The newer copy counts.
            for (const [id, held] of ledger.matches)
              ledger.matches.set(
                id,
                held.map((copy) => (copy.id === charge.id ? charge : copy)),
              );
            return;
          }
          if (!charge.paid && !isInFlight(charge)) {
            ledger.unattributedPendingCharges.delete(charge.id);
            return;
          }
          const emails = [charge.billing_details?.email, charge.receipt_email].flatMap((email) =>
            typeof email === "string" && normalizeSuppressionEmail(email) ? [email] : [],
          );
          if (!emails.length && !charge.paid) {
            ledger.unattributedPendingCharges.add(charge.id);
            return;
          }
          ledger.seen.add(charge.id);
          ledger.unattributedPendingCharges.delete(charge.id);
          if (!emails.length) {
            ledger.unattributedPaidCharges++;
            return;
          }
          const ids = new Set<string>();
          await sequence(emails, async (email) => {
            for (const id of ledger.owners.get(await suppressionHmac(email, input.hmacKey)) ?? [])
              ids.add(id);
          });
          for (const id of ids) ledger.matches.set(id, [...(ledger.matches.get(id) ?? []), charge]);
        });
        if (page.has_more) {
          const next = page.data.at(-1)?.id;
          if (!next || next === cursor) refuse("STRIPE_PAGINATION_INVALID");
          pagesRead++;
          ledger.maxPageMs = Math.max(ledger.maxPageMs, performance.now() - stretch.pageStarted);
          await pages(stretch, next);
        } else {
          pagesRead++;
          ledger.maxPageMs = Math.max(ledger.maxPageMs, performance.now() - stretch.pageStarted);
        }
      };
      await Promise.all(
        stretches.map(async (stretch) => {
          try {
            await pages(stretch, "");
          } catch (error) {
            const stopsRun = stopsTheRun(error);
            if (!failed || (stopsRun && !failed.stopsRun))
              failed = { error, pageMs: performance.now() - stretch.pageStarted, stopsRun };
          }
        }),
      );
      if (failed) throw failed.error;
      ledger.state = { kind: "ready", cursorSeconds };
    } catch (error) {
      if (hasUnknownShape(error)) refuse("STRIPE_GUEST_SHAPE_INVALID");
      const cause = guestFailureCause(error);
      // Customer reads still use the unchanged run-level predicate and never enter this retry.
      if (stopsTheRun(error)) throw error;
      const failingPageMs = failed?.pageMs ?? performance.now() - start;
      ledger.maxPageMs = Math.max(ledger.maxPageMs, failingPageMs);
      ledger.state = {
        kind: "unavailable",
        failure: { ...cause, pagesRead, elapsedMs: performance.now() - start, failingPageMs },
      };
    }
    if (!refresh) ledger.fullScanMs = performance.now() - start;
  }
  // Clockless authority needs current open disputes, not a one-year charge
  // window. One bounded, GET-only scan covers both customers and guest charges.
  // Somebody with a date and an earlier payment needs them too, and a payment
  // shows only while their charges are read. So the first who needs them starts it.
  type OpenDispute = { customer: string | null; hashes: string[] };
  let disputeScan: Promise<OpenDispute[] | null> | undefined;
  const readDisputes = async (): Promise<OpenDispute[] | null> => {
    const started = performance.now();
    try {
      const open = new Array<OpenDispute>();
      const closed = new Set(["won", "lost", "warning_closed"]);
      const scanDisputes = async (cursor: string, pages: number): Promise<void> => {
        if (pages >= 100) refuse("STRIPE_DISPUTE_READ_BUDGET_EXCEEDED");
        const params = new URLSearchParams({ limit: "100", "expand[]": "data.charge" });
        if (cursor) params.set("starting_after", cursor);
        const page = z
          .object({
            data: z.array(
              z.object({
                id: z.string(),
                status: z.string(),
                charge: z.union([z.string(), chargeRecord]),
              }),
            ),
            has_more: z.boolean(),
          })
          .parse(await get("disputes", params));
        await sequence(page.data, async (dispute) => {
          if (closed.has(dispute.status)) return;
          const charge =
            typeof dispute.charge === "string"
              ? chargeRecord.parse(
                  await get(`charges/${encodeURIComponent(dispute.charge)}`, new URLSearchParams()),
                )
              : dispute.charge;
          const hashes = await Promise.all(
            [charge.billing_details?.email, charge.receipt_email].flatMap((email) =>
              typeof email === "string" && normalizeSuppressionEmail(email)
                ? [suppressionHmac(email, input.hmacKey)]
                : [],
            ),
          );
          if (!charge.customer && !hashes.length) refuse("STRIPE_DISPUTE_OWNER_UNKNOWN");
          open.push({ customer: charge.customer ?? null, hashes });
        });
        if (!page.has_more) return;
        const next = page.data.at(-1)?.id;
        if (!next || next === cursor) refuse("STRIPE_PAGINATION_INVALID");
        await scanDisputes(next, pages + 1);
      };
      await scanDisputes("", 0);
      return open;
    } catch {
      // Missing permission, timeout, malformed data or budget is never empty.
      return null;
    } finally {
      ledger.disputeScanMs = Math.max(ledger.disputeScanMs, performance.now() - started);
    }
  };
  const openDisputes = () => (disputeScan ??= readDisputes());
  // As before, people without a date or with a newer account don't wait for a payment.
  if (input.identities.some((identity) => readsOpenDisputes(identity.rails))) await openDisputes();
  /**
   * Whether an invoice can still be paid or a payment is on its way. Undefined if
   * that can't be read.
   *
   * Each read is about a later step than the one before: a draft becomes an open
   * invoice, that starts a payment, and that ends in a charge. So one that moves on
   * while we read shows up in the next read. The charges were read before all of
   * these, so they are read again, and any we haven't seen counts.
   */
  const hasPaymentInFlight = async (
    customers: ReadonlySet<string>,
    seenCharges: ReadonlySet<string>,
    chargesSince: number,
  ): Promise<boolean | undefined> => {
    const some = async (
      pathname: string,
      filter: Record<string, string>,
      counts: (row: { id: string; status: string | null }) => boolean,
      cursor = "",
    ): Promise<boolean> => {
      const params = new URLSearchParams({ ...filter, limit: "100" });
      if (cursor) params.set("starting_after", cursor);
      const page = paymentPage.parse(await get(pathname, params));
      if (page.data.some(counts)) return true;
      if (!page.has_more) return false;
      const next = page.data.at(-1)?.id;
      if (!next || next === cursor) refuse("STRIPE_PAGINATION_INVALID");
      return some(pathname, filter, counts, next);
    };
    try {
      let found = false;
      await sequence([...customers].toSorted(), async (customer) => {
        found ||=
          (await some("invoices", { customer, status: "draft" }, () => true)) ||
          (await some("invoices", { customer, status: "open" }, () => true)) ||
          (await some(
            "payment_intents",
            { customer },
            ({ status }) => status === null || !idlePaymentIntents.has(status),
          )) ||
          (await some(
            "charges",
            { customer, "created[gte]": String(chargesSince) },
            ({ id }) => !seenCharges.has(id),
          ));
      });
      return found;
    } catch {
      // Missing permission, timeout or malformed data is never "nothing".
      return undefined;
    }
  };
  await sequence(input.identities, async (identity) => {
    const readStarted = performance.now();
    // An hour early, in case our clock is wrong. Charges we have seen don't count again.
    const chargesSince = Math.floor(Date.now() / 1000) - 3600;
    // No seeded zero: a partial/unmatched Rails source cannot prove absence of paid access.
    const customers = new Set([
      ...identity.customerIds,
      ...(identity.rails?.customerIds ?? []),
      ...(ledger.knownCustomers.get(identity.id) ?? []),
    ]);
    const state = {
      live: 0,
      latest: 0,
      recentPaid: false,
      paidChargesAfterErasure: 0,
      complete:
        identity.rails?.preAxiomBindings !== undefined && !identity.rails.erasureAt
          ? identity.rails.preAxiomReadComplete === true
          : identity.rails?.coverage === "complete",
      ...(readsOpenDisputes(identity.rails) ? { openDisputes: 0 } : {}),
      paidChargeIdsAfterErasure: new Array<string>(),
      returnedChargeIds: new Array<string>(),
      earlierCharges: new Array<EarlierCharge>(),
      coverageGaps: [...(identity.coverageGaps ?? [])],
    };
    let paidSinceErasure = false;
    let chargeInFlight = false;
    const unresolved = () => {
      if (!state.coverageGaps.includes("STRIPE_ID_UNRESOLVED"))
        state.coverageGaps.push("STRIPE_ID_UNRESOLVED");
      state.complete = false;
    };
    const specific = async (
      pathname: string,
      params: URLSearchParams,
    ): Promise<{ kind: "resolved"; data: unknown } | { kind: "unresolved" }> => {
      try {
        return { kind: "resolved", data: await get(pathname, params) };
      } catch (error) {
        if (
          ["STRIPE_READ_FAILED_HTTP_400", "STRIPE_READ_FAILED_HTTP_404"].includes(errorCode(error))
        ) {
          unresolved();
          return { kind: "unresolved" };
        }
        throw error;
      }
    };
    const seenSubscriptions = new Set<string>();
    const seenCharges = new Set<string>();
    const subscriptionCreated = new Map<string, number>();
    const observeCharge = (charge: z.infer<typeof chargeRecord>) => {
      if (seenCharges.has(charge.id)) return;
      seenCharges.add(charge.id);
      const erasedAt = deletionTime(identity);
      const invoice = charge.invoice;
      // Stripe's times are whole seconds. One from the second of the deletion
      // counts as after it.
      const earlier = (charge.created + 1) * 1000 <= erasedAt;
      if (charge.paid && !earlier) paidSinceErasure = true;
      if (isInFlight(charge)) chargeInFlight = true;
      if (charge.paid && !charge.refunded && earlier)
        state.earlierCharges.push({
          id: charge.id,
          at: charge.created * 1000,
          amountRefunded: charge.amount_refunded ?? null,
          kind:
            invoice === undefined || typeof invoice === "string"
              ? "unknown"
              : invoice?.subscription
                ? "plan"
                : "bought",
        });
      // A new subscription's own charges prove return, not historical billing.
      // Live subscriptions and independent paid evidence still win the group.
      if (
        charge.paid &&
        charge.created * 1000 > erasedAt &&
        invoice &&
        typeof invoice === "object" &&
        invoice.subscription &&
        (subscriptionCreated.get(invoice.subscription) ?? -Infinity) > erasedAt &&
        (subscriptionCreated.get(invoice.subscription) ?? Infinity) <= charge.created * 1000
      ) {
        state.returnedChargeIds.push(charge.id);
        return;
      }
      const checkoutReturn =
        charge.created * 1000 > erasedAt && identity.checkoutChargeIds?.includes(charge.id);
      if (
        charge.paid &&
        !charge.refunded &&
        !checkoutReturn &&
        charge.created * 1000 >= input.asOf - 365 * 86400000
      )
        state.recentPaid = true;
      if (charge.paid && charge.created * 1000 > erasedAt) {
        if (identity.checkoutChargeIds?.includes(charge.id)) {
          if (
            invoice &&
            typeof invoice === "object" &&
            invoice.subscription &&
            invoice.billing_reason === "subscription_cycle"
          ) {
            state.coverageGaps.push("CHECKOUT_ORIGIN_CONFLICT");
            input.onFault({ prefix: identity.hmac.slice(0, 16), kind: "charge_origin_unresolved" });
          }
          return;
        }
        if (
          invoice &&
          typeof invoice === "object" &&
          invoice.subscription &&
          invoice.billing_reason === "subscription_cycle" &&
          (subscriptionCreated.get(invoice.subscription) ?? Infinity) <= erasedAt
        ) {
          state.paidChargesAfterErasure++;
          state.paidChargeIdsAfterErasure.push(charge.id);
          input.onFault({ prefix: identity.hmac.slice(0, 16), kind: "charge_after_erasure" });
        } else {
          if (!state.coverageGaps.includes("CHARGE_ORIGIN_UNRESOLVED"))
            state.coverageGaps.push("CHARGE_ORIGIN_UNRESOLVED");
          input.onFault({ prefix: identity.hmac.slice(0, 16), kind: "charge_origin_unresolved" });
        }
      } else if (!identity.rails?.erasureAt && charge.paid && !charge.refunded)
        input.onFault({ prefix: identity.hmac.slice(0, 16), kind: "charge_time_unknown" });
    };

    const observeSub = (sub: z.infer<typeof subRecord>) => {
      if (seenSubscriptions.has(sub.id)) return;
      seenSubscriptions.add(sub.id);
      subscriptionCreated.set(sub.id, sub.created * 1000);
      state.latest = Math.max(state.latest, sub.created * 1000);
      if (liveStates.has(sub.status)) {
        state.live++;
        input.onFault({ prefix: identity.hmac.slice(0, 16), kind: "live_subscription" });
      } else if (!["canceled", "incomplete_expired"].includes(sub.status)) state.complete = false;
    };
    try {
      await sequence(
        [
          ...new Set([
            ...(identity.rails?.subscriptionIds ?? []),
            ...(identity.subscriptionIds ?? []),
          ]),
        ],
        async (rawId) => {
          const id = z
            .string()
            .regex(/^sub_[A-Za-z0-9]+$/)
            .safeParse(rawId);
          if (!id.success) {
            unresolved();
            return;
          }
          const result = await specific(`subscriptions/${id.data}`, new URLSearchParams());
          if (result.kind === "unresolved") return;
          const linked = subRecord
            .extend({ customer: z.string().regex(/^cus_[A-Za-z0-9]+$/) })
            .parse(result.data);
          customers.add(linked.customer);
          observeSub(linked);
        },
      );
      const emails = [
        ...new Set(identity.emails.flatMap((email) => [email, normalizeSuppressionEmail(email)])),
      ];
      await sequence(emails, async (email) => {
        const next = async (cursor: string): Promise<void> => {
          const params = new URLSearchParams({ email, limit: "100" });
          if (cursor) params.set("starting_after", cursor);
          const page = customerPage.parse(await get("customers", params));
          await sequence(page.data, async (customer) => {
            if (
              customer.email &&
              (await suppressionHmac(customer.email, input.hmacKey)) ===
                (await suppressionHmac(email, input.hmacKey))
            )
              customers.add(customer.id);
          });
          if (page.has_more) {
            const id = page.data.at(-1)?.id;
            if (!id || id === cursor) refuse("STRIPE_PAGINATION_INVALID");
            await next(id);
          }
        };

        try {
          const search = async (cursor: string): Promise<void> => {
            const params = new URLSearchParams({
              query: "email:" + JSON.stringify(normalizeSuppressionEmail(email)),
              limit: "100",
            });
            if (cursor) params.set("page", cursor);
            const page = customerSearchPage.parse(await get("customers/search", params));
            await sequence(page.data, async (customer) => {
              if (
                customer.email &&
                (await suppressionHmac(customer.email, input.hmacKey)) ===
                  (await suppressionHmac(email, input.hmacKey))
              )
                customers.add(customer.id);
            });
            if (page.has_more) {
              const nextPage = page.next_page;
              if (!nextPage || nextPage === cursor) refuse("STRIPE_PAGINATION_INVALID");
              await search(nextPage);
            }
          };
          await search("");
        } catch (error) {
          if (isRunLevelStripeFailure(error)) throw error;
          if (["HTTP_READ_TIMEOUT", "OPERATION_ABORTED", "IO_ETIMEDOUT"].includes(errorCode(error)))
            throw error;
          if (!state.coverageGaps.includes("STRIPE_EMAIL_SEARCH_UNCHECKED"))
            state.coverageGaps.push("STRIPE_EMAIL_SEARCH_UNCHECKED");
          await next("");
        }
      });
      await sequence([...customers].toSorted(), async (customer) => {
        if (!/^cus_[A-Za-z0-9]+$/.test(customer)) {
          unresolved();
          return;
        }
        const subs = async (cursor: string): Promise<void> => {
          const params = new URLSearchParams({ customer, status: "all", limit: "100" });
          if (cursor) params.set("starting_after", cursor);
          const result = await specific("subscriptions", params);
          if (result.kind === "unresolved") return;
          const page = subPage.parse(result.data);
          for (const sub of page.data) observeSub(sub);
          if (page.has_more) {
            const id = page.data.at(-1)?.id;
            if (!id || id === cursor) refuse("STRIPE_PAGINATION_INVALID");
            await subs(id);
          }
        };
        const charges = async (cursor: string): Promise<void> => {
          const erasedAt = deletionTime(identity);
          const since = Math.min(
            input.asOf - 365 * 86400000,
            Number.isFinite(erasedAt) ? erasedAt : input.asOf,
          );
          const params = new URLSearchParams({
            customer,
            limit: "100",
            "created[gte]": String(Math.floor(since / 1000)),
            "expand[]": "data.invoice",
          });
          if (cursor) params.set("starting_after", cursor);
          const result = await specific("charges", params);
          if (result.kind === "unresolved") return;
          const page = chargePage.parse(result.data);
          for (const charge of page.data) observeCharge(charge);
          if (page.has_more) {
            const id = page.data.at(-1)?.id;
            if (!id || id === cursor) refuse("STRIPE_PAGINATION_INVALID");
            await charges(id);
          }
        };
        await subs("");
        await charges("");
      });
    } catch (error) {
      if (!["HTTP_READ_TIMEOUT", "OPERATION_ABORTED", "IO_ETIMEDOUT"].includes(errorCode(error)))
        throw error;
      state.complete = false;
      state.coverageGaps.push("STRIPE_READ_TIMEOUT");
    }
    for (const charge of ledger.matches.get(identity.id) ?? []) observeCharge(charge);
    // Whom an earlier payment holds and nothing else at Stripe does. The answers
    // below matter only for them.
    const heldByPayment =
      canHaveEarlierPayment(identity.rails) &&
      state.live === 0 &&
      !paidSinceErasure &&
      !chargeInFlight &&
      (state.recentPaid || identity.hasRecentPurchase === true);
    const required = readsOpenDisputes(identity.rails);
    if (required || heldByPayment) {
      const disputes = await openDisputes();
      if (disputes !== null)
        state.openDisputes = disputes.filter(
          (dispute) =>
            (dispute.customer !== null && customers.has(dispute.customer)) ||
            dispute.hashes.includes(identity.hmac),
        ).length;
      else if (required) {
        state.complete = false;
        state.coverageGaps.push("STRIPE_DISPUTES_UNKNOWN");
      }
      // Otherwise it stays unread, and an earlier payment holds the person as before.
    }
    if (ledger.state.kind === "unavailable") state.coverageGaps.push("GUEST_CHARGES_UNCHECKED");
    const answered = state.complete && !state.coverageGaps.length;
    const moneyInFlight =
      chargeInFlight ||
      (heldByPayment && answered && state.openDisputes === 0
        ? await hasPaymentInFlight(customers, seenCharges, chargesSince)
        : undefined);
    ledger.knownCustomers.set(identity.id, customers);
    ledger.customerReadMs.set(identity.id, performance.now() - readStarted);
    evidence.set(identity.id, {
      ...state,
      // Both stay out unless the answer is known.
      ...(paidSinceErasure || answered ? { paidSinceErasure } : {}),
      ...(moneyInFlight === undefined ? {} : { moneyInFlight }),
    });
  });
  return evidence;
}
