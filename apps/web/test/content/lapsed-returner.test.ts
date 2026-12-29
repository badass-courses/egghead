import { expect, it, vi } from "vitest";

vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: vi.fn(),
  getMembershipSqlClient: vi.fn(),
}));
const route = vi.hoisted(() => ({ next: null as unknown }));
vi.mock("../../src/signup/signup-route", async (original) => {
  const real = await original<typeof import("../../src/signup/signup-route")>();
  return {
    ...real,
    // A route kind this build doesn't know, injected for one call only.
    resolveMembershipIdentity: async (
      ...input: Parameters<typeof real.resolveMembershipIdentity>
    ) => {
      const next = route.next;
      route.next = null;
      return next === null ? real.resolveMembershipIdentity(...input) : next;
    },
  };
});
import {
  checkoutBilling,
  checkoutBillingRefused,
  exactAccountId,
  lapsedReturnerCleared,
  unlinkedBuyerRefusal,
  type LapsedReturnerReaders,
} from "../../src/subscriptions/lapsed-returner";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import { EndedPlanUnreadError } from "../../src/subscriptions/pilot";

const now = Date.UTC(2026, 11, 21);
type Hit = { railsUserId: string; hasLiveRailsSubscription: boolean };
function readers(
  options: {
    suppressed?: boolean;
    lifted?: boolean;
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
    isLifted: async () => options.lifted ?? false,
    cbUserExists: async () => options.account !== undefined,
    isFormerAddress: async () => false,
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
it("an account without a Rails id is asked about by an address routing can key", async () => {
  const known = readers({ hits: lapsedHit, ...own });
  expect(await unlinkedBuyerRefusal(" Returner@Example.invalid ", known, now)).toBeNull();
  // U+212A KELVIN SIGN lowercases to a plain "k".
  expect(await unlinkedBuyerRefusal("\u212Aim@example.invalid", known, now)).toBe(
    "address_unsupported",
  );
  // No account under exactly this address: never a clearance.
  expect(await unlinkedBuyerRefusal(email, readers({ hits: lapsedHit }), now)).toBe(
    "account_not_found",
  );
  expect(await unlinkedBuyerRefusal(email, readers(), now)).toBe("account_not_found");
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
  ["a suppression row nobody lifted", { suppressed: true, ...own }],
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
it("a lifted address clears the person whose account it is, and nobody else", async () => {
  const known = (account?: string) =>
    readers({ suppressed: true, lifted: true, hits: lapsedHit, ...(account && { account }) });
  expect(await lapsedReturnerCleared(email, signedIn, known(signedIn.userId), now)).toBe(true);
  expect(await lapsedReturnerCleared(email, signedIn, known("user-someone-else"), now)).toBe(false);
  expect(await lapsedReturnerCleared(email, signedIn, known(), now)).toBe(false);
  expect(await lapsedReturnerCleared(email, guest, known(), now)).toBe(false);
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
it("sealed, an old plan that can't be read leaves the billing check unanswered, start and fulfilment", async () => {
  const sealed = (hasRunningOldPlan: () => Promise<boolean>, account: object) =>
    Object.assign(
      readers({
        hits: [{ railsUserId: "105", hasLiveRailsSubscription: true }],
        completedAt: 0,
        ...account,
      }),
      {
        seal: {
          run: async () => ({ seq: 1, completedAt: 0, keyFingerprint: "fixture" }),
          hasRunningOldPlan,
          releasedRailsIds: async () => new Set(),
        },
      },
    );
  const ask = (buyer: typeof guest | typeof signedIn, account: object, old: boolean | null) =>
    checkoutBilling(stripeWith([railsPlan]), email, buyer, {
      now,
      readers: () =>
        sealed(async () => {
          if (old === null) throw new EndedPlanUnreadError("plans", null);
          return old;
        }, account),
    });
  await Promise.all(
    (
      [
        [guest, {}],
        [signedIn, own],
      ] as const
    ).map(async ([buyer, account]) => {
      expect(await ask(buyer, account, false)).toBe("lapsed");
      expect(await ask(buyer, account, true)).toEqual({ refused: "stripe-history" });
      // Not a refusal: the start asks to try again, and a paid order is sent again.
      await expect(ask(buyer, account, null)).rejects.toThrow(EndedPlanUnreadError);
    }),
  );
});
it("an ended plan that still owes refuses with its own reason, without asking routing", async () => {
  const stripe = stripeWith([railsPlan]);
  Object.assign(stripe.invoices, {
    list: async (query: { status: string }) => ({
      data: query.status === "open" ? [{ id: "in_open" }] : [],
      has_more: false,
    }),
  });
  const read = { readers: () => readers({ failSuppression: true }), now };
  expect(await checkoutBilling(stripe, email, guest, read)).toEqual({ refused: "owes" });
  expect(await checkoutBillingRefused(stripe, email, guest, read)).toBe(true);
});
it("their own ended plan clears only when the buyer is named, and a dispute has its own reason", async () => {
  const boughtHere = {
    ...railsPlan,
    customer: "cus_cb",
    metadata: {
      site: "egghead.io",
      egghead_checkout: "membership-v1",
      egghead_owner: "cb",
      userId: signedIn.userId,
      organizationId: "org",
      bulk: "false",
      productId: "egghead-pro",
      priceId: "egghead-pro-annual",
      egghead_checkout_id: "17db1a21-a351-4e5e-b19e-bfed82063ef4",
    },
  };
  const stripe = stripeWith([boughtHere]);
  let disputed = false;
  Object.assign(stripe.customers, { list: async () => ({ data: [], has_more: false }) });
  Object.assign(stripe.charges, {
    list: async () => ({ data: [{ disputed }], has_more: false }),
  });
  const read = {
    customerId: "cus_cb",
    readers: () => readers({ failSuppression: true }),
    now,
  };
  const owner = { userId: signedIn.userId };
  expect(await checkoutBilling(stripe, email, signedIn, { ...read, owner })).toBe("clear");
  // Checkout names nobody yet, so it goes on refusing.
  expect(await checkoutBilling(stripe, email, signedIn, read)).toEqual({
    refused: "stripe-history",
  });
  expect(
    await checkoutBilling(stripe, email, signedIn, { ...read, owner: { userId: "other" } }),
  ).toEqual({ refused: "unmatched-plan" });
  disputed = true;
  expect(await checkoutBilling(stripe, email, signedIn, { ...read, owner })).toEqual({
    refused: "disputed",
  });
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

it("an unknown route kind at runtime never clears", async () => {
  route.next = { kind: "some_future_route" };
  expect(await lapsedReturnerCleared(email, guest, readers(), now)).toBe(false);
  route.next = { kind: "some_future_route" };
  expect(await lapsedReturnerCleared(email, signedIn, readers(own), now)).toBe(false);
});

// PR 230 r3 (Astra B1): a checkout that will create the buyer's customer
// reserves its slot, so a start that clears at the ceiling can't refuse
// after payment.
function historyOf(count: number, paid?: object) {
  const customers = Array.from({ length: count }, (_, index) => ({ id: `cus_rails_${index}` }));
  const stripe = stripeWith([]);
  Object.assign(stripe.customers, {
    list: async () => ({ data: customers, has_more: false }),
  });
  Object.assign(stripe.subscriptions, {
    list: async (query: { customer: string }) => ({
      data:
        query.customer === "cus_new"
          ? paid
            ? [paid]
            : []
          : [{ ...railsPlan, id: `sub_${query.customer}`, customer: query.customer }],
      has_more: false,
    }),
  });
  return stripe;
}
const paidOnNew = { ...railsPlan, id: "sub_cb", customer: "cus_new", status: "active" };
const onNew = { customerId: "cus_new", paidSubscriptionId: "sub_cb", now };
it.each([
  ["guest", guest, {}],
  ["signed-in buyer with no CB customer yet", signedIn, own],
] as const)(
  "9 old customers: the %s start and its fulfilment both clear",
  async (_name, buyer, account) => {
    const clear = () => readers({ hits: lapsedHit, ...account });
    expect(await checkoutBilling(historyOf(9), email, buyer, { readers: clear, now })).toBe(
      "lapsed",
    );
    // Fulfilment also reads the customer the checkout created: 10 in all.
    expect(
      await checkoutBilling(historyOf(9, paidOnNew), email, buyer, { ...onNew, readers: clear }),
    ).toBe("lapsed");
  },
);
it.each([
  ["guest", guest, {}],
  ["signed-in buyer with no CB customer yet", signedIn, own],
] as const)(
  "10 old customers: the %s start refuses, reserving its customer's slot",
  async (_name, buyer, account) => {
    const clear = () => readers({ hits: lapsedHit, ...account });
    expect(await checkoutBilling(historyOf(10), email, buyer, { readers: clear, now })).toEqual({
      refused: "stripe-history",
    });
  },
);
it("the read ceiling is unchanged: 11 customers at fulfilment refuse", async () => {
  const clear = () => readers({ hits: lapsedHit });
  expect(
    await checkoutBilling(historyOf(10, paidOnNew), email, guest, { ...onNew, readers: clear }),
  ).toEqual({ refused: "stripe-history" });
});
it("a signed-in start with its own customer reserves nothing", async () => {
  const account = readers({ hits: lapsedHit, ...own });
  const stripe = historyOf(9);
  // Its own customer is already one of the ten.
  expect(
    await checkoutBilling(stripe, email, signedIn, {
      customerId: "cus_new",
      readers: () => account,
      now,
    }),
  ).toBe("lapsed");
});

// PR 230 r3 (Astra B2): what the start stamps, and what a stamped fulfilment
// does when the old history no longer shows up.
it("the start answers lapsed only for a routed clearance", async () => {
  const clear = () => readers({ hits: lapsedHit });
  expect(
    await checkoutBilling(stripeWith([railsPlan]), email, guest, { readers: clear, now }),
  ).toBe("lapsed");
  expect(await checkoutBilling(stripeWith([]), email, guest, { readers: clear, now })).toBe(
    "clear",
  );
});
it("a stamped fulfilment routes even when the history now reads none", async () => {
  const paid = { ...railsPlan, id: "sub_cb", customer: "cus_cb", status: "active", ended_at: null };
  const stripe = stripeWith([]);
  Object.assign(stripe.customers, { list: async () => ({ data: [], has_more: false }) });
  Object.assign(stripe.subscriptions, {
    list: async () => ({ data: [paid], has_more: false }),
  });
  const read = { customerId: "cus_cb", paidSubscriptionId: "sub_cb", now };
  const live = readers({ hits: [{ railsUserId: "105", hasLiveRailsSubscription: true }], ...own });
  const stale = readers({ completedAt: now - 72 * 60 * 60 * 1000 - 1, ...own });
  const lapsed = readers({ hits: lapsedHit, ...own });
  const answers = await Promise.all(
    [live, stale, lapsed].map((routed) =>
      checkoutBilling(stripe, email, signedIn, { ...read, stamped: true, readers: () => routed }),
    ),
  );
  const refused = { refused: "stripe-history" };
  expect(answers).toEqual([refused, refused, "lapsed"]);
  // Unstamped, the same read is an ordinary checkout and never routes.
  const failing = readers({ failSuppression: true });
  expect(await checkoutBilling(stripe, email, signedIn, { ...read, readers: () => failing })).toBe(
    "clear",
  );
});

it("the account lookup keeps only the exact stored address, after any folded row", () => {
  const rows = [
    // The collation folds accents: this row matches the query but is someone else.
    { id: "folded", email: "r\u00e9turner@example.invalid" },
    { id: "exact", email },
  ];
  expect(exactAccountId(rows, email)).toBe("exact");
  expect(exactAccountId(rows.slice(0, 1), email)).toBeNull();
});
