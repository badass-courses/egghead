import { z } from "zod";
import { suppressionHmac, normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { sequence } from "./erasure-cb-sequence";
import { refuse } from "./erasure-cb-evidence";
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
  subscriptionIds?: string[];
  checkoutChargeIds?: string[];
  rails: RailsFacts | undefined;
};
const customerPage = z.object({
  data: z.array(z.object({ id: z.string(), email: z.string().nullable().optional() })),
  has_more: z.boolean(),
});
const subRecord = z.object({ id: z.string(), created: z.number(), status: z.string() });
const subPage = z.object({
  data: z.array(subRecord),
  has_more: z.boolean(),
});
const chargeRecord = z.object({
  id: z.string(),
  created: z.number(),
  paid: z.boolean(),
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
export async function readStripe(input: {
  key: string;
  hmacKey: string;
  identities: BillingIdentity[];
  asOf: number;
  onFault: (fault: BillingFault) => void;
  http?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}): Promise<StripeEvidence> {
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
  const observers = new Map<string, (charge: z.infer<typeof chargeRecord>) => void>();
  await sequence(input.identities, async (identity) => {
    // No seeded zero: a partial/unmatched Rails source cannot prove absence of paid access.
    const customers = new Set([...identity.customerIds, ...(identity.rails?.customerIds ?? [])]);
    const state = {
      live: 0,
      latest: 0,
      recentPaid: false,
      paidChargesAfterErasure: 0,
      complete: identity.rails?.coverage === "complete",
      paidChargeIdsAfterErasure: new Array<string>(),
      coverageGaps: new Array<string>(),
    };
    const seenSubscriptions = new Set<string>();
    const seenCharges = new Set<string>();
    const subscriptionCreated = new Map<string, number>();
    const observeCharge = (charge: z.infer<typeof chargeRecord>) => {
      if (seenCharges.has(charge.id)) return;
      seenCharges.add(charge.id);
      if (charge.paid && !charge.refunded && charge.created * 1000 >= input.asOf - 365 * 86400000)
        state.recentPaid = true;
      const erasedAt = Date.parse(identity.rails?.erasureAt ?? "");
      if (charge.paid && charge.created * 1000 > erasedAt) {
        const invoice = charge.invoice;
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
    observers.set(identity.id, observeCharge);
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
          .parse(rawId);
        const linked = subRecord
          .extend({ customer: z.string().regex(/^cus_[A-Za-z0-9]+$/) })
          .parse(await get(`subscriptions/${id}`, new URLSearchParams()));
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
      await next("");
    });
    await sequence([...customers].toSorted(), async (customer) => {
      const subs = async (cursor: string): Promise<void> => {
        const params = new URLSearchParams({ customer, status: "all", limit: "100" });
        if (cursor) params.set("starting_after", cursor);
        const page = subPage.parse(await get("subscriptions", params));
        for (const sub of page.data) observeSub(sub);
        if (page.has_more) {
          const id = page.data.at(-1)?.id;
          if (!id || id === cursor) refuse("STRIPE_PAGINATION_INVALID");
          await subs(id);
        }
      };
      const charges = async (cursor: string): Promise<void> => {
        const erasedAt = Date.parse(identity.rails?.erasureAt ?? "");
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
        const page = chargePage.parse(await get("charges", params));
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
    evidence.set(identity.id, state);
  });
  // Stripe's charge list has no billing-email filter. Stream one customer-less scan,
  // matching identities locally; do not export other buyers or assume customer:null is zero.
  if (input.identities.length) {
    const gaps = () => {
      for (const state of evidence.values())
        if (!state.coverageGaps?.includes("GUEST_CHARGES_UNCHECKED"))
          state.coverageGaps?.push("GUEST_CHARGES_UNCHECKED");
    };
    const since = Math.min(
      input.asOf - 365 * 86400000,
      ...input.identities.map((identity) => {
        const at = Date.parse(identity.rails?.erasureAt ?? "");
        return Number.isFinite(at) ? at : input.asOf;
      }),
    );
    const owners = new Map<string, string[]>();
    await sequence(input.identities, (identity) =>
      sequence(identity.emails, async (email) => {
        const digest = await suppressionHmac(email, input.hmacKey);
        owners.set(digest, [...new Set([...(owners.get(digest) ?? []), identity.id])]);
      }),
    );
    try {
      const guests = async (cursor: string): Promise<void> => {
        const params = new URLSearchParams({
          limit: "100",
          "created[gte]": String(Math.floor(since / 1000)),
          "expand[]": "data.invoice",
        });
        if (cursor) params.set("starting_after", cursor);
        const page = chargePage.parse(await get("charges", params));
        await sequence(page.data, async (charge) => {
          if (charge.customer || !charge.paid) return;
          const emails = [
            ...new Set(
              [charge.billing_details?.email, charge.receipt_email].flatMap((email) =>
                typeof email === "string" && normalizeSuppressionEmail(email).length > 0
                  ? [email]
                  : [],
              ),
            ),
          ];
          if (charge.customer === undefined || !emails.length) {
            gaps();
            return;
          }
          const ids = new Set<string>();
          await sequence(emails, async (email) => {
            for (const id of owners.get(await suppressionHmac(email, input.hmacKey)) ?? [])
              ids.add(id);
          });
          for (const id of ids) observers.get(id)?.(charge);
        });
        if (page.has_more) {
          const next = page.data.at(-1)?.id;
          if (!next || next === cursor) refuse("STRIPE_PAGINATION_INVALID");
          await guests(next);
        }
      };
      await guests("");
    } catch {
      gaps();
    }
  }
  return evidence;
}
