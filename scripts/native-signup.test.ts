// Pure tests for the native signup start (CB signup slice 2). No database,
// network, Stripe or email provider: every dependency is a recorded fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  nativeSignupOffered,
  planSignupStartEmail,
  type SignupStartPlanDeps,
} from "../apps/web/src/signup/native-signup-start";
import {
  SIGNUP_START_FAILURE,
  acceptSignupStart,
  deferSignupStart,
} from "../apps/web/src/signup/native-signup-defer";
import { signupEmail } from "../apps/web/src/signup/signup-emails";
import type { RailsRouteReason, SignupRoute } from "../apps/web/src/signup/signup-route";
import { parseRailsUserId } from "../apps/web/src/signup/legacy-identity-index";
import { classicPricing } from "../apps/web/src/subscriptions/individual-pricing";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  continueSignupCheckout,
  signupCheckoutIdempotencyKey,
  type SignupCheckoutDeps,
  type SignupCheckoutOpen,
} from "../apps/web/src/signup/native-signup-checkout";
import type { ClaimedSignupCheckout } from "../apps/web/src/signup/native-signup-intent-store";
import {
  hostedSignupCheckout,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "../packages/core/src/membership-offer";

const EMAIL = "buyer@example.invalid";
const HMAC = "c".repeat(64);
const ORIGIN = "https://egghead.example";
const LINK = "11111111-2222-4333-8444-555555555555.secretsecretsecretsecretsecretsecretsecr000";

function fakeDeps(route: SignupRoute, overrides: Partial<SignupStartPlanDeps> = {}) {
  const calls: string[] = [];
  const deps: SignupStartPlanDeps = {
    route: async (email) => {
      calls.push(`route:${email === EMAIL}`);
      return route;
    },
    intentStoreReady: async () => {
      calls.push("ready");
      return true;
    },
    identityHmac: async () => {
      calls.push("hmac");
      return HMAC;
    },
    issueCheckoutLink: async (input) => {
      calls.push(`checkout:${input.identityHmac === HMAC}`);
      return { kind: "issued", linkToken: LINK };
    },
    existingUserId: async () => {
      calls.push("user");
      return "user-1";
    },
    issueSignInLink: async (input) => {
      calls.push(`signin:${input.userId}`);
      return "s".repeat(43);
    },
    now: () => new Date("2026-12-15T12:00:00.000Z"),
    ...overrides,
  };
  return { deps, calls };
}
const plan = (route: SignupRoute, overrides: Partial<SignupStartPlanDeps> = {}) => {
  const fake = fakeDeps(route, overrides);
  return planSignupStartEmail(
    { emailNormalized: EMAIL, plan: "annual", origin: ORIGIN },
    fake.deps,
  ).then((result) => ({ result, calls: fake.calls }));
};
const REASONS: readonly RailsRouteReason[] = [
  "flag_off",
  "suppressed",
  "index_unavailable",
  "ambiguous_index",
  "live_rails_subscription",
  "rails_id_already_linked",
];

void test("route table: exactly one email per route, and the email never names the reason", async () => {
  const fresh = await plan({ kind: "cb_new" });
  assert.equal(fresh.result?.kind, "continue_checkout");
  assert.deepEqual(fresh.calls, ["route:true", "ready", "hmac", "checkout:true"]);
  const linked = await plan({ kind: "cb_link", railsUserId: parseRailsUserId("42") });
  assert.equal(linked.result?.kind, "continue_checkout");
  const existing = await plan({ kind: "existing_cb_account" });
  assert.equal(existing.result?.kind, "sign_in");
  assert.deepEqual(existing.calls, ["route:true", "user", "signin:user-1"]);
  await mapInOrder(REASONS, async (reason) => {
    const rails = await plan({ kind: "rails", reason });
    assert.deepEqual(rails.result, { kind: "rails_checkout", url: classicPricing("annual") });
    // A Rails route mints nothing.
    assert.deepEqual(rails.calls, ["route:true"]);
  });
});

void test("links carry a token only: never the email, its HMAC or a Rails id", async () => {
  const urls = [
    (await plan({ kind: "cb_new" })).result?.url,
    (await plan({ kind: "cb_link", railsUserId: parseRailsUserId("42") })).result?.url,
    (await plan({ kind: "existing_cb_account" })).result?.url,
  ];
  for (const url of urls) {
    assert.ok(url);
    const parsed = new URL(url);
    assert.equal(parsed.origin, ORIGIN);
    for (const forbidden of [EMAIL, encodeURIComponent(EMAIL), "buyer", HMAC, "42"])
      assert.equal(url.includes(forbidden), false, forbidden);
  }
  const checkout = new URL(urls[0] ?? "");
  assert.equal(checkout.pathname, "/signup/checkout");
  assert.equal(checkout.searchParams.get("t"), LINK);
  const signIn = new URL(urls[2] ?? "");
  assert.equal(signIn.pathname, "/signin/link");
  assert.equal(signIn.searchParams.get("t"), "s".repeat(43));
  // The sign-in callback returns to the pricing page, never off-site.
  assert.equal(
    signIn.searchParams.get("next"),
    "/pricing?checkout=individual&plan=annual&resume=1",
  );
});

void test("intent table absent with the flag on: Rails email, nothing minted, no error", async () => {
  const absent = await plan({ kind: "cb_new" }, { intentStoreReady: async () => false });
  assert.deepEqual(absent.result, { kind: "rails_checkout", url: classicPricing("annual") });
  assert.equal(
    absent.calls.some((call) => call.startsWith("checkout")),
    false,
  );
});

void test("a parked paid intent gets no email; a vanished existing account goes to Rails", async () => {
  assert.equal(
    (await plan({ kind: "cb_new" }, { issueCheckoutLink: async () => ({ kind: "parked" }) }))
      .result,
    null,
  );
  const vanished = await plan(
    { kind: "existing_cb_account" },
    { existingUserId: async () => null },
  );
  assert.equal(vanished.result?.kind, "rails_checkout");
  assert.equal(
    vanished.calls.some((call) => call.startsWith("signin")),
    false,
  );
});

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
};

void test("accept: the confirmed, normalised email only; errors name the field, not the value", () => {
  assert.deepEqual(acceptSignupStart(form({ email: "  Buyer@Example.Invalid ", confirmed: "1" })), {
    ok: true,
    emailNormalized: EMAIL,
  });
  assert.deepEqual(acceptSignupStart(form({ email: EMAIL })), { ok: false, error: "unconfirmed" });
  assert.deepEqual(acceptSignupStart(form({ email: EMAIL, confirmed: "yes" })), {
    ok: false,
    error: "unconfirmed",
  });
  for (const bad of ["", "not-an-email", `${"a".repeat(250)}@x.io`])
    assert.deepEqual(acceptSignupStart(form({ email: bad, confirmed: "1" })), {
      ok: false,
      error: "invalid-email",
    });
});

void test("neutral response: the request path reads no route, mints nothing and sends nothing", async () => {
  // Every route resolves the same way on the request path, because none is read
  // there: the deps factory runs only in deferred work after the response.
  await mapInOrder(
    [
      { kind: "cb_new" },
      { kind: "existing_cb_account" },
      { kind: "rails", reason: "suppressed" },
    ] as const,
    async (route) => {
      let built = 0;
      let sent = 0;
      const errors: unknown[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => void errors.push(args.join(" "));
      try {
        const value = await deferSignupStart(
          { emailNormalized: EMAIL, plan: null, origin: ORIGIN },
          () => {
            built += 1;
            return fakeDeps(route).deps;
          },
          async () => {
            sent += 1;
          },
        );
        assert.equal(value, undefined);
      } finally {
        console.error = original;
      }
      assert.equal(built, 0);
      assert.equal(sent, 0);
      // Outside a Next request, scheduling fails closed with a fixed line only.
      for (const line of errors) {
        assert.equal(String(line).includes(EMAIL), false);
        assert.notEqual(line, SIGNUP_START_FAILURE);
      }
    },
  );
});

void test("emails: one plain transactional message per kind, the link escaped, no reason given", () => {
  const url = `${ORIGIN}/signup/checkout?t=a&plan=annual`;
  for (const kind of ["continue_checkout", "sign_in", "rails_checkout"] as const) {
    const email = signupEmail({ kind, to: EMAIL, from: "egghead <x@egghead.example>", url });
    assert.equal(email.to, EMAIL);
    assert.ok(email.text.includes(url));
    assert.ok(email.html.includes("t=a&amp;plan=annual"));
    for (const reason of [...REASONS, "suppress", "erase", "Rails", "index"])
      assert.equal(
        `${email.subject} ${email.text}`.toLowerCase().includes(reason.toLowerCase()),
        false,
      );
  }
});

void test("flag off, signed in or a team page: the pricing page renders main's sign-in handoff", () => {
  assert.equal(nativeSignupOffered({ individual: true, signedIn: false, enabled: true }), true);
  for (const input of [
    { individual: true, signedIn: false, enabled: false },
    { individual: true, signedIn: true, enabled: true },
    { individual: false, signedIn: false, enabled: true },
  ])
    assert.equal(nativeSignupOffered(input), false);
});

const INTENT = "11111111-2222-4333-8444-555555555555";
const CLAIMED: ClaimedSignupCheckout = {
  identityHmac: HMAC,
  intentId: INTENT,
  emailNormalized: EMAIL,
  attempt: 2,
  expiresAt: new Date("2026-12-16T12:00:00.000Z"),
  openSessionId: null,
};
const SELECTION = {
  priceId: "egghead-pro-monthly",
  quotedCents: "2500",
  plan: "monthly",
  origin: ORIGIN,
  country: "US",
} as const;

function checkoutDeps(
  route: SignupRoute,
  claimed: ClaimedSignupCheckout | null = CLAIMED,
  open: SignupCheckoutOpen = {
    kind: "opened",
    session: { id: "cs_test_1", url: "https://checkout.example/cs_test_1", expiresAt: new Date(0) },
  },
) {
  const calls: string[] = [];
  const deps: SignupCheckoutDeps = {
    claim: async (token) => {
      calls.push(`claim:${token === LINK}`);
      return claimed;
    },
    route: async (email) => {
      calls.push(`route:${email === EMAIL}`);
      return route;
    },
    restart: async (input) => {
      calls.push(`restart:${input.emailNormalized === EMAIL}:${input.plan}`);
    },
    open: async (_claimed, selection) => {
      calls.push(`open:${selection.priceId}`);
      return open;
    },
    record: async (_claimed, session) => {
      calls.push(`record:${session.id}`);
    },
    now: () => new Date("2026-12-15T12:00:00.000Z"),
  };
  return { calls, deps };
}

void test("checkout click: a native route opens one session, records it and redirects to Stripe", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" });
  assert.deepEqual(await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps), {
    kind: "redirect",
    url: "https://checkout.example/cs_test_1",
  });
  assert.deepEqual(calls, [
    "claim:true",
    "route:true",
    "open:egghead-pro-monthly",
    "record:cs_test_1",
  ]);
});

void test("checkout click: an unusable link touches nothing else", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, null);
  assert.deepEqual(await continueSignupCheckout({ linkToken: "x", selection: SELECTION }, deps), {
    kind: "link_invalid",
  });
  assert.deepEqual(calls, ["claim:false"]);
});

void test("checkout click: a changed route gets the start email for that route, never a payment page", async () => {
  const railsUserId = parseRailsUserId(7);
  assert.ok(railsUserId);
  if (!railsUserId) return;
  const routes: SignupRoute[] = [
    { kind: "existing_cb_account" },
    { kind: "rails", reason: "suppressed" },
    { kind: "rails", reason: "live_rails_subscription" },
  ];
  await mapInOrder(routes, async (route) => {
    const { calls, deps } = checkoutDeps(route);
    assert.deepEqual(
      await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps),
      { kind: "check_email" },
    );
    assert.deepEqual(calls, ["claim:true", "route:true", "restart:true:monthly"]);
  });
  const linked = checkoutDeps({ kind: "cb_link", railsUserId });
  assert.equal(
    (await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, linked.deps)).kind,
    "redirect",
  );
});

void test("checkout click: a refusal records nothing", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, {
    kind: "refused",
    reason: "already-paid",
  });
  assert.deepEqual(await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps), {
    kind: "refused",
    reason: "already-paid",
  });
  assert.deepEqual(calls, ["claim:true", "route:true", "open:egghead-pro-monthly"]);
});

void test("guest checkout: intent-only references, one seat, card only, and its own return page", () => {
  const body = hostedSignupCheckout({
    signupIntentId: INTENT,
    productId: "egghead-pro",
    priceId: "egghead-pro-monthly",
    country: "US",
    stripePriceId: "price_x",
    customerId: "cus_x",
    origin: ORIGIN,
  });
  assert.deepEqual(body.line_items, [{ price: "price_x", quantity: 1 }]);
  assert.deepEqual(body.payment_method_types, ["card"]);
  assert.equal(body.client_reference_id, INTENT);
  assert.equal(body.metadata.egghead_checkout_id, INTENT);
  assert.equal(body.metadata.signup_intent_id, INTENT);
  assert.equal(body.metadata.signup, "native");
  assert.equal(body.metadata.egghead_owner, "cb");
  assert.equal("userId" in body.metadata, false);
  assert.deepEqual(body.subscription_data.metadata, body.metadata);
  assert.equal(body.success_url, `${ORIGIN}/signup/thanks?session_id={CHECKOUT_SESSION_ID}`);
  for (const value of Object.values(body.metadata)) assert.equal(value.includes("@"), false);
  assert.equal(signupCheckoutIdempotencyKey(INTENT, 2), `egghead-signup-checkout:${INTENT}:2`);
});

void test("guest customer: only this intent's single-purpose CB customer is reused", () => {
  const own = signupGuestCustomerMetadata(INTENT);
  assert.equal(isSignupGuestCustomer(own, INTENT), true);
  assert.equal(isSignupGuestCustomer(own, "22222222-2222-4333-8444-555555555555"), false);
  assert.equal(isSignupGuestCustomer({ ...own, userId: "u1" }, INTENT), false);
  assert.equal(isSignupGuestCustomer({ ...own, client_id: "c" }, INTENT), false);
  assert.equal(isSignupGuestCustomer({ ...own, egghead_owner: "rails" }, INTENT), false);
  assert.equal(isSignupGuestCustomer({}, INTENT), false);
});

void test("the signed-out start needs the flag and constrained auth, or it keeps the sign-in handoff", async () => {
  const { nativeSignupStartAvailable } =
    await import("../apps/web/src/signup/native-signup-runtime");
  const saved = process.env["EGGHEAD_LOGIN_ONLY_CANARY"];
  try {
    Reflect.deleteProperty(process.env, "EGGHEAD_LOGIN_ONLY_CANARY");
    // The flag alone would promise an email the deferred pipeline cannot store.
    assert.equal(nativeSignupStartAvailable({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }), false);
    process.env["EGGHEAD_LOGIN_ONLY_CANARY"] = "1";
    assert.equal(nativeSignupStartAvailable({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "1" }), true);
    assert.equal(nativeSignupStartAvailable({}), false);
    assert.equal(nativeSignupStartAvailable({ EGGHEAD_NATIVE_SIGNUP_ENABLED: "true" }), false);
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "EGGHEAD_LOGIN_ONLY_CANARY");
    else process.env["EGGHEAD_LOGIN_ONLY_CANARY"] = saved;
  }
});
