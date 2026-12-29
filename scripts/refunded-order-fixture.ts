// A Stripe that holds one refunded order, for the tests of close-refunded-order.
// Every part can be changed, and it answers reads only: a write would throw.
import assert from "node:assert/strict";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import {
  membershipCustomerMetadata,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import type { Connection } from "mysql2/promise";
import { applyClose, planClose } from "./close-refunded-order";

type Metadata = Record<string, string>;
export type FakeCustomer = {
  id: string;
  email: string;
  metadata: Metadata;
  balance?: number;
  livemode?: boolean;
  deleted?: true;
};
/** What checkout wrote on the customer of an order with these tags. */
const customerOf = (order: Metadata): Metadata =>
  order["userId"]
    ? membershipCustomerMetadata(order["userId"])
    : signupGuestCustomerMetadata(order["signup_intent_id"] ?? "");
export type FakeSession = {
  id: string;
  customer: string;
  customer_details: { email: string };
  status: string;
  payment_status: string;
  expires_at: number;
  metadata: Metadata;
  subscription: string | null;
  invoice: string | null;
};
type FakePlan = {
  id: string;
  customer: string;
  status: string;
  created: number;
  ended_at: number | null;
  metadata: Metadata;
};
type FakeInvoice = {
  id: string;
  customer: string;
  status: string;
  status_transitions: { paid_at: number | null };
  subscription: string | null;
  amount_paid: number;
  currency: string;
  charge: string | null;
};
type FakeCharge = { id: string; customer: string; amount_captured: number; disputed: boolean };
type FakeRefund = { id: string; charge: string; status: string; amount: number; currency: string };

export const secondsAgo = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;

export function refundedStripe() {
  const state = {
    /** The mode of the key, and of every customer that says nothing else. */
    live: false,
    customers: [] as FakeCustomer[],
    sessions: [] as FakeSession[],
    plans: [] as FakePlan[],
    invoices: [] as FakeInvoice[],
    charges: [] as FakeCharge[],
    disputes: [] as { id: string; charge: string }[],
    refunds: [] as FakeRefund[],
    pageSize: 100,
    /** Reads, by Stripe's name for them, that say there is more. */
    unfinished: new Set<string>(),
    /** Runs before each read, by Stripe's own name for it. */
    before: async (_read: string): Promise<void> => {},
    reads: [] as string[],
  };
  const read = async <T>(name: string, answer: () => T) => {
    state.reads.push(name);
    await state.before(name);
    return structuredClone(answer());
  };
  const page = <T extends { id: string }>(
    rows: readonly T[],
    { limit, starting_after }: { limit: number; starting_after?: string },
  ) => {
    const from = starting_after ? rows.findIndex((row) => row.id === starting_after) + 1 : 0;
    const size = Math.min(limit, state.pageSize);
    return { data: rows.slice(from, from + size), has_more: rows.length > from + size };
  };
  type Page = { limit: number; starting_after?: string };
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(stripe.customers, {
    list: ({ email, limit }: { email: string; limit: number }) =>
      read("customers.list", () =>
        page(
          state.customers.filter((row) => row.email === email),
          { limit },
        ),
      ),
    search: ({ query, limit }: { query: string; limit: number }) =>
      read("customers.search", () =>
        page(
          state.customers.filter(
            (row) => `email:${JSON.stringify(row.email.toLowerCase())}` === query,
          ),
          { limit },
        ),
      ),
    retrieve: (id: string) =>
      read("customers.retrieve", () => {
        const found = state.customers.find((row) => row.id === id);
        if (!found)
          throw Object.assign(new Error("no such customer"), {
            type: "StripeInvalidRequestError",
            code: "resource_missing",
            statusCode: 404,
          });
        if (found.deleted) return { id, deleted: true };
        return {
          ...found,
          balance: found.balance ?? 0,
          livemode: found.livemode ?? state.live,
        };
      }),
  });
  Object.assign(stripe.checkout.sessions, {
    retrieve: (id: string) =>
      read("sessions.retrieve", () => {
        const found = state.sessions.find((row) => row.id === id);
        assert.ok(found, "no such session");
        return found;
      }),
    list: ({
      customer,
      customer_details: details,
      ...input
    }: Page & { customer?: string; customer_details?: { email: string } }) => {
      assert.ok(customer || details?.email, "never every session there is");
      const name = customer ? "sessions.list" : "sessions.list by address";
      return read(name, () => ({
        ...page(
          state.sessions.filter((row) =>
            customer ? row.customer === customer : row.customer_details.email === details?.email,
          ),
          input,
        ),
        ...(state.unfinished.has(name) ? { data: [], has_more: true } : {}),
      }));
    },
  });
  Object.assign(stripe.subscriptions, {
    search: ({ query, limit }: { query: string; limit: number }) =>
      read("subscriptions.search", () => {
        const [, name = "", value] = /^metadata\["(\w+)"\]:"([\w-]+)"$/.exec(query) ?? [];
        assert.ok(value, "not a search Stripe takes");
        const found = state.plans.filter((row) => row.metadata[name] === value);
        return {
          data: found.slice(0, limit),
          has_more: found.length > limit || state.unfinished.has("subscriptions.search"),
        };
      }),
    list: ({ customer, status, ...input }: Page & { customer: string; status: string }) =>
      read("subscriptions.list", () => {
        // Without a status Stripe leaves canceled plans out. The only other list anyone
        // asks for is of the canceled ones, to find whose they are.
        assert.ok(["all", "canceled"].includes(status), "a list that hides some plans");
        return page(
          state.plans
            .filter((row) => row.customer === customer)
            .filter((row) => status === "all" || row.status === status)
            .map((row) =>
              Object.assign(row, {
                items: {
                  has_more: false,
                  data: [
                    { price: { id: "price_x", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } },
                  ],
                },
              }),
            ),
          input,
        );
      }),
  });
  Object.assign(stripe.invoices, {
    list: ({ customer, status, ...input }: Page & { customer: string; status?: string }) =>
      read("invoices.list", () =>
        page(
          state.invoices.filter(
            (row) => row.customer === customer && (!status || row.status === status),
          ),
          input,
        ),
      ),
  });
  Object.assign(stripe.charges, {
    list: ({ customer, ...input }: Page & { customer: string }) =>
      read("charges.list", () =>
        page(
          state.charges.filter((charge) => charge.customer === customer),
          input,
        ),
      ),
    retrieve: (id: string) =>
      read("charges.retrieve", () => {
        const found = state.charges.find((row) => row.id === id);
        assert.ok(found, "no such charge");
        return found;
      }),
  });
  Object.assign(stripe.disputes, {
    list: ({ charge, ...input }: Page & { charge: string }) =>
      read("disputes.list", () =>
        page(
          state.disputes.filter((row) => row.charge === charge),
          input,
        ),
      ),
  });
  Object.assign(stripe.refunds, {
    list: ({ charge, ...input }: Page & { charge: string }) =>
      read("refunds.list", () =>
        page(
          state.refunds.filter((row) => row.charge === charge),
          input,
        ),
      ),
  });

  /** One paid session with its plan canceled and its payment sent back. */
  const refunded = (
    n: string,
    order: { email: string; metadata: Metadata; amount: number; sessionId?: string; at?: number },
  ) => {
    const { email, metadata, amount } = order;
    const at = order.at ?? secondsAgo(4 * 3600);
    const customer = `cus_${n}`;
    const session: FakeSession = {
      id: order.sessionId ?? `cs_${n}`,
      customer,
      customer_details: { email },
      status: "complete",
      payment_status: "paid",
      expires_at: at + 35 * 60,
      metadata,
      subscription: `sub_${n}`,
      invoice: `in_${n}`,
    };
    const plan: FakePlan = {
      id: `sub_${n}`,
      customer,
      status: "canceled",
      created: at + 60,
      ended_at: secondsAgo(3600),
      metadata,
    };
    const invoice: FakeInvoice = {
      id: `in_${n}`,
      customer,
      status: "paid",
      status_transitions: { paid_at: at + 60 },
      subscription: plan.id,
      amount_paid: amount,
      currency: "usd",
      charge: `ch_${n}`,
    };
    const charge: FakeCharge = {
      id: `ch_${n}`,
      customer,
      amount_captured: amount,
      disputed: false,
    };
    const refund: FakeRefund = {
      id: `re_${n}`,
      charge: charge.id,
      status: "succeeded",
      amount,
      currency: "usd",
    };
    if (!state.customers.some((row) => row.id === customer))
      state.customers.push({ id: customer, email, metadata: customerOf(metadata) });
    state.sessions.push(session);
    state.plans.push(plan);
    state.invoices.push(invoice);
    state.charges.push(charge);
    state.refunds.push(refund);
    return { customer, session, plan, invoice, charge, refund };
  };
  return { stripe, state, refunded };
}
export type RefundedStripe = ReturnType<typeof refundedStripe>;

/**
 * Close an order that a real delivery held, as the script would after its
 * refund. Its session's expiry is moved back first: nobody waits for it here.
 */
export async function closeAfterRefund(
  db: Connection,
  hash: (email: string) => Promise<string>,
  order: { email: string; metadata: Metadata; amount: number; sessionId: string },
) {
  const { stripe, refunded } = refundedStripe();
  refunded("closed", order);
  await db.query(
    "UPDATE egghead_NativeSignupIntent SET sessionExpiresAt = UTC_TIMESTAMP(3) - INTERVAL 1 HOUR WHERE identityHmac = ?",
    [await hash(order.email)],
  );
  const deps = { db, stripe, target: "f".repeat(64), live: false, hash };
  const request = {
    version: 1 as const,
    email: order.email,
    supportReference: "case-1",
    preparedBy: "first-person",
  };
  const { plan, refusals } = await planClose(deps, request);
  assert.deepEqual(refusals, []);
  assert.ok(plan);
  return applyClose(deps, { plan, request, approvedBy: "second-person" });
}
