import { expect, it, vi } from "vitest";

vi.mock("../../src/subscriptions/database", () => ({ getMembershipSqlClient: vi.fn() }));
import {
  checkoutBillingRefused,
  lapsedReturnerCleared,
  type LapsedReturnerReaders,
} from "../../src/subscriptions/lapsed-returner";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";

const now = Date.UTC(2026, 11, 21);
type Hit = { railsUserId: string; hasLiveRailsSubscription: boolean };
function readers(
  options: {
    suppressed?: boolean;
    /** The CB account stored under the address, if any. */
    account?: string;
    hits?: readonly Hit[];
    completedAt?: number;
    failSuppression?: boolean;
  } = {},
): LapsedReturnerReaders {
  return {
    isSuppressed: async () => {
      if (options.failSuppression) throw new Error("outage");
      return options.suppressed ?? false;
    },
    cbUserExists: async () => options.account !== undefined,
    cbUserIdForEmail: async () => options.account ?? null,
    railsIdHeldByOtherCbUser: async () => false,
    legacyIndex: {
      newestCompletedRun: async () => ({
        seq: 1,
        completedAt: options.completedAt ?? now - 60_000,
        keyFingerprint: "fixture",
      }),
      keyFingerprint: async () => "fixture",
      lookup: async () =>
        (options.hits ?? []).map((hit) => ({
          railsUserId: parseRailsUserId(hit.railsUserId),
          hasLiveRailsSubscription: hit.hasLiveRailsSubscription,
        })),
    },
  };
}
const email = "returner@example.invalid";
const lapsedHit = [{ railsUserId: "105", hasLiveRailsSubscription: false }];
const guest = { kind: "guest" } as const;
const signedIn = { kind: "signed-in", userId: "user-returner" } as const;
const own = { account: signedIn.userId };

it("clears a lapsed Rails payer whom routing would send to CB", async () => {
  expect(await lapsedReturnerCleared(email, guest, readers({ hits: lapsedHit }), now)).toBe(true);
  expect(await lapsedReturnerCleared(email, guest, readers(), now)).toBe(true);
  expect(
    await lapsedReturnerCleared(email, signedIn, readers({ hits: lapsedHit, ...own }), now),
  ).toBe(true);
  // Mixed case and padding normalise first.
  expect(await lapsedReturnerCleared(" Returner@Example.invalid ", guest, readers(), now)).toBe(
    true,
  );
});
it("routing reads the clock it is given", async () => {
  const fresh = readers({ completedAt: now - 60_000 });
  expect(await lapsedReturnerCleared(email, guest, fresh, now)).toBe(true);
  // The same run, read 72 hours later, is stale.
  expect(await lapsedReturnerCleared(email, guest, fresh, now + 72 * 60 * 60 * 1000)).toBe(false);
});
it("the legacy index breaks a tie with Stripe: a live Rails subscription refuses", async () => {
  const live = [{ railsUserId: "105", hasLiveRailsSubscription: true }];
  expect(await lapsedReturnerCleared(email, guest, readers({ hits: live }), now)).toBe(false);
  expect(await lapsedReturnerCleared(email, signedIn, readers({ hits: live, ...own }), now)).toBe(
    false,
  );
});
it.each([
  ["a suppression row, lifted or not", { suppressed: true, ...own }],
  ["a stale index", { completedAt: now - 72 * 60 * 60 * 1000 - 1, ...own }],
  ["an index from the future", { completedAt: now + 5 * 60 * 1000 + 1, ...own }],
  [
    "an ambiguous index",
    {
      ...own,
      hits: [
        { railsUserId: "105", hasLiveRailsSubscription: false },
        { railsUserId: "106", hasLiveRailsSubscription: false },
      ],
    },
  ],
])("refuses on %s", async (_name, options) => {
  expect(await lapsedReturnerCleared(email, guest, readers(options), now)).toBe(false);
  expect(await lapsedReturnerCleared(email, signedIn, readers(options), now)).toBe(false);
});
it("a signed-in buyer must resolve to their own CB account", async () => {
  // No account under the address at all.
  expect(await lapsedReturnerCleared(email, signedIn, readers({ hits: lapsedHit }), now)).toBe(
    false,
  );
  // An account, but someone else's.
  expect(
    await lapsedReturnerCleared(
      email,
      signedIn,
      readers({ hits: lapsedHit, account: "user-someone-else" }),
      now,
    ),
  ).toBe(false);
});
it("a guest never takes a fresh customer for an existing CB account", async () => {
  expect(await lapsedReturnerCleared(email, guest, readers({ hits: lapsedHit, ...own }), now)).toBe(
    false,
  );
});
it("refuses an address routing cannot read", async () => {
  const refused = await Promise.all(
    ["", "rëturner@example.invalid", "returner@\u212aexample.invalid"].map((bad) =>
      lapsedReturnerCleared(bad, guest, readers(), now),
    ),
  );
  expect(refused).toEqual([false, false, false]);
});
it("a failed suppression read throws and never clears", async () => {
  await expect(
    lapsedReturnerCleared(email, guest, readers({ failSuppression: true }), now),
  ).rejects.toThrow("suppression_read_failed");
});

// The billing check both fresh-customer starts call: the signed-in start in
// checkout.ts and the guest's billingElsewhere port in
// native-signup-checkout-runtime.ts.
function stripeWith(plans: readonly object[]) {
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(stripe.customers, {
    list: async () => ({ data: [{ id: "cus_rails" }], has_more: false }),
    search: async () => ({ data: [], has_more: false }),
    retrieve: async (id: string) => ({ id, balance: 0 }),
  });
  Object.assign(stripe.subscriptions, {
    list: async () => ({ data: plans, has_more: false }),
  });
  Object.assign(stripe.invoices, { list: async () => ({ data: [], has_more: false }) });
  return stripe;
}
const railsPlan = {
  id: "sub_rails",
  customer: "cus_rails",
  status: "canceled",
  ended_at: 1_700_000_000,
  metadata: {},
  items: {
    data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price_rails" } }],
    has_more: false,
  },
};
it.each([
  ["guest", guest, {}],
  ["signed-in", signedIn, own],
] as const)(
  "the %s start lets an ended-only history through and refuses a live one",
  async (_name, buyer, account) => {
    const clear = readers({ hits: lapsedHit, ...account });
    expect(
      await checkoutBillingRefused(stripeWith([railsPlan]), email, buyer, {
        readers: () => clear,
        now,
      }),
    ).toBe(false);
    expect(
      await checkoutBillingRefused(stripeWith([]), email, buyer, { readers: () => clear, now }),
    ).toBe(false);
    const live = { ...railsPlan, status: "active", ended_at: null, cancel_at_period_end: true };
    expect(
      await checkoutBillingRefused(stripeWith([live]), email, buyer, { readers: () => clear, now }),
    ).toBe(true);
    const livingInRails = readers({
      hits: [{ railsUserId: "105", hasLiveRailsSubscription: true }],
      ...account,
    });
    expect(
      await checkoutBillingRefused(stripeWith([railsPlan]), email, buyer, {
        readers: () => livingInRails,
        now,
      }),
    ).toBe(true);
  },
);
it("fulfilment asks routing again: Rails alive since the start refuses the paid plan", async () => {
  const paid = {
    ...railsPlan,
    id: "sub_cb",
    customer: "cus_cb",
    status: "active",
    ended_at: null,
  };
  const stripe = stripeWith([]);
  Object.assign(stripe.customers, {
    list: async () => ({ data: [{ id: "cus_rails" }], has_more: false }),
  });
  Object.assign(stripe.subscriptions, {
    list: async (query: { customer: string }) => ({
      data: query.customer === "cus_cb" ? [paid] : [railsPlan],
      has_more: false,
    }),
  });
  const paidRead = { customerId: "cus_cb", paidSubscriptionId: "sub_cb", now };
  const live = [{ railsUserId: "105", hasLiveRailsSubscription: true }];
  const outcomes = await Promise.all(
    (
      [
        [guest, {}],
        [signedIn, own],
      ] as const
    ).flatMap(([buyer, account]) =>
      [lapsedHit, live].map((hits) =>
        checkoutBillingRefused(stripe, email, buyer, {
          ...paidRead,
          readers: () => readers({ hits, ...account }),
        }),
      ),
    ),
  );
  // Per buyer: still lapsed clears, alive again refuses.
  expect(outcomes).toEqual([false, true, false, true]);
});
it("no egghead history never consults routing", async () => {
  const failing = readers({ failSuppression: true });
  expect(
    await checkoutBillingRefused(stripeWith([]), email, guest, { readers: () => failing, now }),
  ).toBe(false);
  await expect(
    checkoutBillingRefused(stripeWith([railsPlan]), email, guest, { readers: () => failing, now }),
  ).rejects.toThrow("suppression_read_failed");
});
