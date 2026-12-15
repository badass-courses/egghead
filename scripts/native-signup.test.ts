// Pure tests for the native signup start (CB signup slice 2). No database,
// network, Stripe or email provider: every dependency is a recorded fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  nativeSignupOffered,
  planSignupStartEmail,
  type SignupStartPlan,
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
  openSignupSession,
  SIGNUP_OPENING_GRACE_MS,
  type SignupSessionPorts,
  type SignupStripeSession,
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

const urlOf = (result: SignupStartPlan) => ("url" in result ? result.url : undefined);

void test("links carry a token only: never the email, its HMAC or a Rails id", async () => {
  const urls = [
    urlOf((await plan({ kind: "cb_new" })).result),
    urlOf((await plan({ kind: "cb_link", railsUserId: parseRailsUserId("42") })).result),
    urlOf((await plan({ kind: "existing_cb_account" })).result),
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

void test("the Rails mail is the public classic pricing page: no email, id or query beyond the plan (Sol r2 a2)", async () => {
  await mapInOrder([null, "monthly", "quarterly", "annual"] as const, async (choice) => {
    const fake = fakeDeps({ kind: "rails", reason: "suppressed" });
    const rails = await planSignupStartEmail(
      { emailNormalized: EMAIL, plan: choice, origin: ORIGIN },
      fake.deps,
    );
    const url = new URL(urlOf(rails) ?? "");
    assert.equal(`${url.origin}${url.pathname}`, "https://egghead.io/pricing");
    assert.deepEqual(
      [...url.searchParams],
      [["checkout", "classic"], ...(choice ? [["plan", choice]] : [])],
    );
    assert.equal(url.hash, "");
    for (const forbidden of [EMAIL, encodeURIComponent(EMAIL), "buyer", HMAC, LINK])
      assert.equal(url.href.includes(forbidden), false, forbidden);
  });
});

void test("intent table absent with the flag on: Rails email, nothing minted, no error", async () => {
  const absent = await plan({ kind: "cb_new" }, { intentStoreReady: async () => false });
  assert.deepEqual(absent.result, { kind: "rails_checkout", url: classicPricing("annual") });
  assert.equal(
    absent.calls.some((call) => call.startsWith("checkout")),
    false,
  );
});

void test("a parked paid intent gets a payment-received note with no link (Sol r2 a3); a vanished existing account goes to Rails", async () => {
  const parkedRoutes: readonly SignupRoute[] = [
    { kind: "cb_new" },
    { kind: "cb_link", railsUserId: parseRailsUserId("42") },
  ];
  await mapInOrder(parkedRoutes, async (route) =>
    assert.deepEqual(
      (await plan(route, { issueCheckoutLink: async () => ({ kind: "parked" }) })).result,
      { kind: "payment_received" },
    ),
  );
  const note = signupEmail({
    kind: "payment_received",
    to: EMAIL,
    from: "egghead <x@egghead.example>",
  });
  assert.equal(note.subject, "We received your egghead payment");
  assert.ok(note.text.includes("Support is setting up your access"));
  assert.ok(note.text.includes("support@egghead.io"));
  assert.ok(!/https?:|href=|t=|token/i.test(note.text + note.html));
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
  step: { kind: "open" },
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
    claimed: { ...CLAIMED, attempt: 3 },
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
    record: async (owner, session) => {
      calls.push(`record:${session.id}:${owner.attempt}`);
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
    // Recorded under the attempt that owns the session, not the claim's.
    "record:cs_test_1:3",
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

const AT = new Date("2026-12-15T12:00:00.000Z");
const stripeSession = (patch: Partial<SignupStripeSession> = {}): SignupStripeSession => ({
  id: "cs_test_open",
  url: "https://checkout.stripe.com/c/pay/cs_test_open",
  status: "open",
  clientReferenceId: INTENT,
  metadataIntentId: INTENT,
  expiresAt: 1_800_000_000,
  livemode: false,
  ...patch,
});

function sessionPorts(
  options: {
    retrieved?: SignupStripeSession;
    found?: SignupStripeSession[];
    billingElsewhere?: boolean;
    begins?: boolean;
    now?: Date;
  } = {},
) {
  const calls: string[] = [];
  const ports: SignupSessionPorts = {
    live: false,
    retrieve: async (id) => {
      calls.push(`retrieve:${id}`);
      return options.retrieved ?? stripeSession();
    },
    findSessions: async (intentId, since) => {
      calls.push(`find:${intentId === INTENT}:${since.toISOString()}`);
      return options.found ?? [];
    },
    create: async (claimed) => {
      calls.push(`create:${claimed.attempt}`);
      return stripeSession({ id: `cs_test_new_${claimed.attempt}` });
    },
    billingElsewhere: async () => {
      calls.push("billing");
      return options.billingElsewhere ?? false;
    },
    begin: async (claimed) => {
      calls.push(`begin:${claimed.attempt}`);
      return options.begins === false
        ? null
        : { ...claimed, attempt: claimed.attempt + 1, step: { kind: "open" } };
    },
    alert: (code, id) => {
      calls.push(`alert:${code}:${id}`);
    },
    now: () => options.now ?? AT,
  };
  return { calls, ports };
}
const reuse = (sessionId: string): ClaimedSignupCheckout => ({
  ...CLAIMED,
  step: { kind: "reuse", sessionId },
});
const recover = (openingSince: Date): ClaimedSignupCheckout => ({
  ...CLAIMED,
  step: { kind: "recover", openingSince },
});
const outcome = (result: Awaited<ReturnType<typeof openSignupSession>>) =>
  result.kind === "opened"
    ? `opened:${result.session.id}:${result.claimed.attempt}`
    : `refused:${result.reason}`;

void test("open step: billing is checked, then exactly one create under this attempt", async () => {
  const fresh = sessionPorts();
  assert.equal(outcome(await openSignupSession(CLAIMED, fresh.ports)), "opened:cs_test_new_2:2");
  assert.deepEqual(fresh.calls, ["billing", "create:2"]);
  const elsewhere = sessionPorts({ billingElsewhere: true });
  assert.equal(
    outcome(await openSignupSession(CLAIMED, elsewhere.ports)),
    "refused:billing-elsewhere",
  );
  assert.deepEqual(elsewhere.calls, ["billing"]);
});

void test("reuse step: an open session of this intent is returned and nothing is created", async () => {
  const { calls, ports } = sessionPorts();
  assert.equal(
    outcome(await openSignupSession(reuse("cs_test_open"), ports)),
    "opened:cs_test_open:2",
  );
  assert.deepEqual(calls, ["retrieve:cs_test_open"]);
  const paid = sessionPorts({ retrieved: stripeSession({ status: "complete" }) });
  assert.equal(
    outcome(await openSignupSession(reuse("cs_test_open"), paid.ports)),
    "refused:already-paid",
  );
  assert.deepEqual(paid.calls, ["retrieve:cs_test_open"]);
});

void test("reuse step (Sol r1 pay-2): an open session that is not this intent's is refused, never shadowed", async () => {
  const patches: Partial<SignupStripeSession>[] = [
    { metadataIntentId: "99999999-2222-4333-8444-555555555555" },
    { clientReferenceId: null },
    { url: null },
  ];
  await mapInOrder(patches, async (patch) => {
    const { calls, ports } = sessionPorts({ retrieved: stripeSession(patch) });
    assert.equal(
      outcome(await openSignupSession(reuse("cs_test_open"), ports)),
      "refused:needs-support",
    );
    assert.deepEqual(calls, [
      "retrieve:cs_test_open",
      "alert:signup-session-mismatch:cs_test_open",
    ]);
  });
});

void test("reuse step: an expired session hands the intent to one new attempt, or waits if another click took it", async () => {
  const expired = sessionPorts({ retrieved: stripeSession({ status: "expired" }) });
  assert.equal(
    outcome(await openSignupSession(reuse("cs_test_open"), expired.ports)),
    "opened:cs_test_new_3:3",
  );
  assert.deepEqual(expired.calls, ["retrieve:cs_test_open", "begin:2", "billing", "create:3"]);
  const lost = sessionPorts({ retrieved: stripeSession({ status: "expired" }), begins: false });
  assert.equal(
    outcome(await openSignupSession(reuse("cs_test_open"), lost.ports)),
    "refused:checkout-pending",
  );
  assert.deepEqual(lost.calls, ["retrieve:cs_test_open", "begin:2"]);
});

void test("recover step: finds what the earlier click created, or waits; never creates under its attempt", async () => {
  const since = new Date(AT.getTime() - 60_000);
  const found = sessionPorts({ found: [stripeSession({ id: "cs_test_earlier" })] });
  assert.equal(
    outcome(await openSignupSession(recover(since), found.ports)),
    "opened:cs_test_earlier:2",
  );
  assert.deepEqual(found.calls, [`find:true:${since.toISOString()}`]);

  const paid = sessionPorts({
    found: [stripeSession({ id: "cs_test_paid", status: "complete" })],
  });
  assert.equal(
    outcome(await openSignupSession(recover(since), paid.ports)),
    "refused:already-paid",
  );

  const waiting = sessionPorts();
  assert.equal(
    outcome(await openSignupSession(recover(since), waiting.ports)),
    "refused:checkout-pending",
  );
  assert.deepEqual(waiting.calls, [`find:true:${since.toISOString()}`, "billing"]);

  // Sessions of other intents never count, open or paid.
  const others = sessionPorts({
    found: [
      stripeSession({ id: "cs_other", metadataIntentId: "99999999-2222-4333-8444-555555555555" }),
      stripeSession({ id: "cs_other_paid", status: "complete", clientReferenceId: "x" }),
    ],
  });
  assert.equal(
    outcome(await openSignupSession(recover(since), others.ports)),
    "refused:checkout-pending",
  );

  const two = sessionPorts({
    found: [stripeSession({ id: "cs_a" }), stripeSession({ id: "cs_b" })],
  });
  assert.equal(
    outcome(await openSignupSession(recover(since), two.ports)),
    "refused:needs-support",
  );
  assert.deepEqual(two.calls.slice(1), [
    "alert:signup-session-duplicate:cs_a",
    "alert:signup-session-duplicate:cs_b",
  ]);
});

void test("recover step: after the grace window with nothing in Stripe, one click takes over with a new attempt", async () => {
  const stale = new Date(AT.getTime() - SIGNUP_OPENING_GRACE_MS - 1);
  const takeover = sessionPorts();
  assert.equal(
    outcome(await openSignupSession(recover(stale), takeover.ports)),
    "opened:cs_test_new_3:3",
  );
  assert.deepEqual(takeover.calls.slice(1), ["billing", "begin:2", "billing", "create:3"]);
  const lost = sessionPorts({ begins: false });
  assert.equal(
    outcome(await openSignupSession(recover(stale), lost.ports)),
    "refused:checkout-pending",
  );
  assert.ok(!lost.calls.some((call) => call.startsWith("create")));
});

void test("a session in the other Stripe mode, or one Stripe returns for another intent, is never used", async () => {
  const wrongMode = sessionPorts({ retrieved: stripeSession({ livemode: true }) });
  await assert.rejects(openSignupSession(reuse("cs_test_open"), wrongMode.ports));
  const { ports } = sessionPorts();
  await assert.rejects(
    openSignupSession(CLAIMED, {
      ...ports,
      create: async () => stripeSession({ clientReferenceId: "someone-else" }),
    }),
  );
});
