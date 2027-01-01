// Pure tests for the native signup start (CB signup slice 2). No database,
// network, Stripe or email provider: every dependency is a recorded fake.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { sendSignupStartNow } from "../apps/web/src/signup/native-signup-defer";
import { test, type TestContext } from "node:test";
import {
  type BlockedReturn,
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
import { hasHeldPayment } from "../apps/web/src/signup/native-signup-runtime";
import { checkoutSupportReference } from "../apps/web/src/subscriptions/alerts";
import { NATIVE_SIGNUP_INTENT_STATES } from "../apps/web/src/db/native-signup-intents";
import { linkCodeIn } from "../apps/web/src/signup/link-code";
import { signupEmail } from "../apps/web/src/signup/signup-emails";
import { isAsciiEmail, storedEmailIs } from "../apps/web/src/signup/stored-email";
import {
  existingUserId,
  SIGNIN_LINK_TTL_MS,
  signInLinkNext,
} from "../apps/web/src/signup/signin-link";
import { askPostmark } from "../apps/web/src/coursebuilder/email-delivery";
import { EmailUnansweredError } from "../apps/web/src/coursebuilder/email-failure";
import { LINK_WINDOW_MS } from "../apps/web/src/coursebuilder/send-window";
import { expireLocalSignupSession } from "../apps/web/src/signup/native-signup-checkout-runtime";
import { resolvePaidSignupRoute } from "../apps/web/src/signup/signup-route";
import type { RailsRouteReason, SignupRoute } from "../apps/web/src/signup/signup-route";
import { parseRailsUserId } from "../apps/web/src/signup/legacy-identity-index";
import { classicPricing } from "../apps/web/src/subscriptions/individual-pricing";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  continueSignupCheckout,
  repeatedSignupCheckout,
  openSignupSession,
  type SignupSessionPorts,
  type SignupStripeSession,
  signupCheckoutIdempotencyKey,
  type SignupCheckoutDeps,
  type SignupCheckoutOpen,
} from "../apps/web/src/signup/native-signup-checkout";
import type {
  ClaimedSignupCheckout,
  SignupCheckoutOrder,
} from "../apps/web/src/signup/native-signup-intent-store";
import { SIGNUP_CHECKOUT_TOKEN_TTL_MS } from "../apps/web/src/signup/native-signup-intent-store";
import { CHECKOUT_SESSION_SECONDS } from "../packages/core/src/checkout-session";
import {
  hostedSignupCheckout,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "../packages/core/src/membership-offer";

const EMAIL = "buyer@example.invalid";
const HMAC = "c".repeat(64);
const ORIGIN = "https://egghead.example";
const LINK = "11111111-2222-4333-8444-555555555555.secretsecretsecretsecretsecretsecretsecr000";

/** The marks take a moment to save, so a flow that doesn't wait for one shows. */
const save = () => new Promise((resolve) => setTimeout(resolve, 5));
function fakeDeps(route: SignupRoute, overrides: Partial<SignupStartPlanDeps> = {}) {
  const calls: string[] = [];
  const deps: SignupStartPlanDeps = {
    route: async (email) => {
      calls.push(`route:${email === EMAIL}`);
      return route;
    },
    blockedReturn: null,
    intentStoreReady: async () => {
      calls.push("ready");
      return true;
    },
    identityHmac: async () => {
      calls.push("hmac");
      return HMAC;
    },
    hasHeldPayment: async (identityHmac) => {
      calls.push(`held:${identityHmac === HMAC}`);
      return false;
    },
    classicSells: () => true,
    reserveSend: async (email) => {
      calls.push(`reserve:${email === EMAIL}`);
      return true;
    },
    allowEmail: async (kind, email) => {
      calls.push(`limit:${kind}:${email === EMAIL}`);
      return true;
    },
    emailSent: async () => {
      await save();
      calls.push("marked sent");
    },
    giveBackEmail: async () => {
      await save();
      calls.push("given back");
    },
    liftHold: async () => async () => {},
    firstRequest: async (press, email) => {
      calls.push(`press:${press}:${email === EMAIL}`);
      return true;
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
    signInOrigin: async () => ORIGIN,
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
const NO_ACCOUNT = { existingUserId: async () => null };
const REASONS: readonly RailsRouteReason[] = [
  "flag_off",
  "suppressed",
  "index_unavailable",
  "ambiguous_index",
  "live_rails_subscription",
  "old_plan_unread",
  "rails_id_already_linked",
  "former_address",
];

void test("route table: exactly one email per route, and the email never names the reason", async () => {
  const fresh = await plan({ kind: "cb_new" });
  assert.equal(fresh.result?.kind, "continue_checkout");
  assert.deepEqual(fresh.calls, [
    "route:true",
    "ready",
    "hmac",
    "held:true",
    "limit:checkout:true",
    "hmac",
    "checkout:true",
  ]);
  const linked = await plan({ kind: "cb_link", railsUserId: parseRailsUserId("42") });
  assert.equal(linked.result?.kind, "continue_checkout");
  const existing = await plan({ kind: "existing_cb_account" });
  assert.equal(existing.result?.kind, "sign_in");
  assert.deepEqual(existing.calls, [
    "route:true",
    "user",
    "hmac",
    "held:true",
    "limit:signin:true",
    "signin:user-1",
  ]);
  await mapInOrder(REASONS, async (reason) => {
    if (reason === "former_address") return;
    const rails = await plan({ kind: "rails", reason });
    if (reason === "suppressed") {
      // Delivery refuses an erased address, so nothing about it is read or counted.
      assert.equal(rails.result, null);
      assert.deepEqual(rails.calls, ["route:true"]);
      return;
    }
    assert.deepEqual(rails.result, { kind: "rails_checkout", url: classicPricing("annual") });
    // A Rails route mints nothing. It only checks for a held payment first.
    assert.deepEqual(rails.calls, ["route:true", "hmac", "held:true"]);
  });
});

/** Their membership is here, so the existing site can't help them. */
const movedAway = (route: SignupRoute, overrides: Partial<SignupStartPlanDeps>) =>
  route.kind === "existing_cb_account" ||
  (route.kind === "rails" && route.reason === "former_address") ||
  "issueCheckoutLink" in overrides;

void test("a held paid order comes before every fallback, on either site, for individuals and teams", async (t) => {
  t.mock.method(console, "warn", () => {});
  const fallbacks: readonly (readonly [SignupRoute, Partial<SignupStartPlanDeps>])[] = [
    ...REASONS.map((reason) => [{ kind: "rails", reason }, NO_ACCOUNT] as const),
    [{ kind: "cb_new" }, { ...NO_ACCOUNT, intentStoreReady: async () => false }],
    [{ kind: "existing_cb_account" }, NO_ACCOUNT],
    [{ kind: "cb_new" }, { ...NO_ACCOUNT, issueCheckoutLink: async () => ({ kind: "fulfilled" }) }],
  ];
  const starts = [
    { emailNormalized: EMAIL, plan: "annual", origin: ORIGIN },
    {
      emailNormalized: EMAIL,
      plan: "annual",
      team: { interval: "annual", quantity: 5 },
      origin: ORIGIN,
    },
  ] as const;
  await mapInOrder(starts, (input) =>
    mapInOrder(fallbacks, async ([route, overrides]) => {
      const label = `${"team" in input ? "team" : "individual"} ${JSON.stringify(route)}`;
      const send = (
        held: () => Promise<boolean>,
        classicSells = true,
        account: Partial<SignupStartPlanDeps> = {},
      ) =>
        planSignupStartEmail(
          input,
          fakeDeps(route, {
            ...overrides,
            ...account,
            hasHeldPayment: held,
            classicSells: () => classicSells,
          }).deps,
        );
      const received = { kind: "payment_received" };
      // An erased address gets no mail at all, on either site.
      const erased = route.kind === "rails" && route.reason === "suppressed";
      // Paid comes first whether or not they have an account here. With one, an
      // existing-account route signs them in before anything is held.
      const accounts = [null, ...(route.kind === "rails" ? ["user-1"] : [])];
      await mapInOrder(accounts, async (userId) => {
        const paid = (classicSells: boolean) =>
          send(async () => true, classicSells, { existingUserId: async () => userId });
        await mapInOrder([true, false], async (classicSells) =>
          assert.deepEqual(
            await paid(classicSells),
            erased ? null : received,
            `${label} ${userId} ${classicSells}`,
          ),
        );
      });
      const help = { kind: "checkout_help", url: `${ORIGIN}/login` };
      const unpaid = await send(async () => false);
      if (erased) assert.equal(unpaid, null, label);
      else if ("team" in input) assert.equal(unpaid?.kind, "team_support", label);
      else if (movedAway(route, overrides)) assert.deepEqual(unpaid, help, label);
      else assert.equal(unpaid?.kind, "rails_checkout", label);
      const after = await send(async () => false, false);
      if (erased) assert.equal(after, null, label);
      else if ("team" in input) assert.equal(after?.kind, "team_support", label);
      else assert.ok(after?.kind.startsWith("checkout_"), label);
      // Unreadable is not "hasn't paid": the start fails and nothing is sent. For an
      // erased address it isn't even read.
      await mapInOrder(erased ? [] : [true, false], (classicSells) =>
        assert.rejects(
          send(async () => {
            throw new Error("read failed");
          }, classicSells),
          /read failed/,
          label,
        ),
      );
    }),
  );
});

const linksMinted = (calls: readonly string[]) =>
  calls.filter((call) => call.startsWith("signin:") || call.startsWith("checkout:"));

void test("a buyer who has paid gets no sign-in or checkout link, and none is minted", async () => {
  const routes: readonly (readonly [SignupRoute, Partial<SignupStartPlanDeps>])[] = [
    [{ kind: "existing_cb_account" }, {}],
    [{ kind: "cb_new" }, {}],
    [{ kind: "cb_link", railsUserId: parseRailsUserId("42") }, {}],
    // Fulfilled by another order's click, while this one is still unfinished.
    [{ kind: "cb_new" }, { issueCheckoutLink: async () => ({ kind: "fulfilled" }) }],
  ];
  await mapInOrder(routes, async ([route, overrides]) => {
    // The last route passes the first check, and is paid by the time of the second.
    const late = "issueCheckoutLink" in overrides;
    const start = (held: () => Promise<boolean>) => {
      let reads = 0;
      const fake = fakeDeps(route, {
        ...overrides,
        hasHeldPayment: async () => {
          reads += 1;
          return late && reads === 1 ? false : held();
        },
      });
      const input = { emailNormalized: EMAIL, plan: "annual", origin: ORIGIN } as const;
      return { sent: planSignupStartEmail(input, fake.deps), calls: fake.calls };
    };
    const paid = start(async () => true);
    assert.deepEqual(await paid.sent, { kind: "payment_received" }, route.kind);
    assert.deepEqual(linksMinted(paid.calls), [], route.kind);
    // Stripe or the database can't say: nothing is minted or sent.
    const unknown = start(async () => {
      throw new Error("read failed");
    });
    await assert.rejects(unknown.sent, /read failed/, route.kind);
    assert.deepEqual(linksMinted(unknown.calls), [], route.kind);
  });
});

/** What was logged since the last look. */
function said({ mock }: { mock: { calls: { arguments: unknown[] }[]; resetCalls: () => void } }) {
  const lines = mock.calls.map((call) => call.arguments);
  mock.resetCalls();
  return lines;
}
void test("the held-payment read: paid states, or an open order Stripe calls complete", async (context) => {
  const over = (
    result: () => Promise<[unknown, unknown]>,
    complete: (sessionId: string) => Promise<boolean> = async () => assert.fail("asked Stripe"),
  ) => hasHeldPayment({ query: result }, HMAC, complete);
  const states = async (sessionId: string | null, complete?: (id: string) => Promise<boolean>) =>
    (
      await mapInOrder(NATIVE_SIGNUP_INTENT_STATES, async (state) =>
        (await over(async () => [[{ state, sessionId }], []], complete)) ? [state] : [],
      )
    ).flat();
  const held = ["parked", "paid_pending", "pay_parked"];
  const failed = new Error("Native signup payment check failed");
  const errors = context.mock.method(console, "error", () => {});
  const warnings = context.mock.method(console, "warn", () => {});
  // Without a session only the recorded states count, and an open order, which
  // always has one, can't be told either way.
  const open = new Set<string>(["session_open", "pay_open"]);
  await mapInOrder(NATIVE_SIGNUP_INTENT_STATES, async (state) => {
    const read = over(async () => [[{ state, sessionId: null }], []]);
    if (!open.has(state)) return assert.equal(await read, held.includes(state), state);
    await assert.rejects(read, failed);
    return assert.deepEqual(said(errors), [
      [`[egghead-subscriptions] alert=earlier-payment-no-session {"state":"${state}"}`],
    ]);
  });
  // A row we don't recognise still says so, without what was in it.
  await assert.rejects(
    over(async () => [[{ state: null, sessionId: HMAC }], []]),
    failed,
  );
  assert.deepEqual(said(warnings), [
    [
      '[egghead-subscriptions] warning=earlier-payment-unreadable {"source":"database","name":"ZodError","type":null,"code":null}',
    ],
  ]);
  // Payments aren't set up here, so the real Stripe read can't start.
  await assert.rejects(
    hasHeldPayment({ query: async () => [[{ state: "pay_open", sessionId: "cs_x" }], []] }, HMAC),
    failed,
  );
  assert.deepEqual(said(errors), [
    [
      `[egghead-subscriptions] alert=earlier-payment-unreadable ${JSON.stringify({
        source: "stripe",
        reference: checkoutSupportReference("cs_x"),
        name: "NotConfigured",
        type: "not-configured",
        code: null,
      })}`,
    ],
  ]);
  assert.deepEqual(said(warnings), []);
  const asked: string[] = [];
  const answer = (complete: boolean) => async (sessionId: string) => {
    asked.push(sessionId);
    return complete;
  };
  assert.deepEqual(await states("cs_recorded", answer(false)), held);
  assert.deepEqual(asked.splice(0), ["cs_recorded", "cs_recorded"]);
  assert.deepEqual(
    new Set(await states("cs_recorded", answer(true))),
    new Set([...held, "session_open", "pay_open"]),
  );
  assert.equal(asked.length, 2);
  await assert.rejects(
    over(
      async () => [[{ state: "pay_open", sessionId: "cs_recorded" }], []],
      async () => {
        throw new Error("no answer");
      },
    ),
    /no answer/,
  );
  assert.equal(await over(async () => [[], []]), false);
  await assert.rejects(
    over(async () => {
      throw Object.assign(new Error(`lost ${HMAC}`), { errno: 2013 });
    }),
    (error: unknown) => error instanceof Error && !error.message.includes(HMAC),
  );
});

void test("past the limit nothing is made or sent, so the last link emailed still works", async () => {
  const cases: readonly (readonly [
    SignupRoute,
    Partial<SignupStartPlanDeps>,
    "checkout" | "signin",
  ])[] = [
    [{ kind: "cb_new" }, {}, "checkout"],
    [{ kind: "cb_link", railsUserId: parseRailsUserId("42") }, {}, "checkout"],
    [{ kind: "existing_cb_account" }, {}, "signin"],
    // Paid and fulfilled since the route read, so the link is a sign-in one.
    [{ kind: "cb_new" }, { issueCheckoutLink: async () => ({ kind: "fulfilled" }) }, "signin"],
  ];
  await mapInOrder(cases, async ([route, overrides, limited]) => {
    const asked: string[] = [];
    const { result, calls } = await plan(route, {
      ...overrides,
      allowEmail: async (kind) => {
        asked.push(kind);
        return kind !== limited;
      },
    });
    assert.equal(result, null, route.kind);
    assert.equal(asked.at(-1), limited);
    assert.equal(
      calls.some((call) => call.startsWith("signin:") || call.startsWith("checkout:")),
      false,
    );
  });
});

const urlOf = (result: SignupStartPlan | null) =>
  result && "url" in result ? result.url : undefined;

const heldAfterSwitch = (reason: RailsRouteReason, overrides: Partial<SignupStartPlanDeps> = {}) =>
  plan({ kind: "rails", reason }, { classicSells: () => false, ...overrides });

void test("a blocked address: only a link of its own, never an ordinary one or a checkout", async (t) => {
  t.mock.method(console, "warn", () => {});
  const asked: unknown[] = [];
  const answering = (answer: BlockedReturn | null): Partial<SignupStartPlanDeps> => ({
    ...NO_ACCOUNT,
    blockedReturn: async (...input) => {
      asked.push(input.slice(0, 2));
      return answer;
    },
  });
  const url = `${ORIGIN}/signin/link?next=%2F#a=sealed`;
  const link = answering({ kind: "link", url });
  const read = ["route:true", "hmac", "held:true"];

  const sent = await heldAfterSwitch("suppressed", link);
  assert.deepEqual(sent.result, { kind: "sign_in", url, blocked: true });
  assert.deepEqual(sent.calls, read);
  assert.deepEqual(asked.splice(0), [[EMAIL, "/pricing?checkout=individual&plan=annual&resume=1"]]);
  assert.deepEqual((await heldAfterSwitch("suppressed", answering(null))).result, null);
  // Whoever we couldn't sell to without the block hears it as anybody else does.
  const cases: readonly [RailsRouteReason, string, string][] = [
    ["live_rails_subscription", "checkout_help", "/login"],
    ["ambiguous_index", "checkout_help", "/login"],
    ["former_address", "checkout_help", "/login"],
    ["index_unavailable", "checkout_unavailable", "/pricing"],
  ];
  await mapInOrder(cases, async ([reason, kind, path]) => {
    const { result, calls } = await heldAfterSwitch(
      "suppressed",
      answering({ kind: "held", reason }),
    );
    assert.deepEqual(result, { kind, url: ORIGIN + path, blocked: true }, reason);
    assert.equal(calls.at(-1), "reserve:true");
  });
  asked.length = 0;
  // Support has their payment. And while the classic site sells, nobody is brought back.
  const paid = await heldAfterSwitch("suppressed", { ...link, hasHeldPayment: async () => true });
  const before = await plan({ kind: "rails", reason: "suppressed" }, link);
  assert.deepEqual([paid.result, before.result, before.calls], [null, null, ["route:true"]]);
  // Nobody else is asked about a block.
  await mapInOrder(REASONS, async (reason) => {
    if (reason === "suppressed") return;
    const { result } = await heldAfterSwitch(reason, link);
    assert.ok(result && !("blocked" in result), reason);
  });
  await plan({ kind: "cb_new" }, link);
  assert.deepEqual(asked, []);
});

const heldLine = (reason: string, team = "no") =>
  `[egghead-subscriptions] warning=signup-held {"reason":"${reason}","team":"${team}"}`;

void test("once this site is egghead.io, every held address gets a way forward, and never a classic link", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const later = new Set<RailsRouteReason>(["index_unavailable", "old_plan_unread", "flag_off"]);
  await mapInOrder(REASONS, async (reason) => {
    const [member, stranger] = [
      await heldAfterSwitch(reason),
      await heldAfterSwitch(reason, NO_ACCOUNT),
    ];
    if (reason === "suppressed") {
      // Delivery refuses an erased address, so nothing is read, minted or reserved.
      for (const { result, calls } of [member, stranger]) {
        assert.equal(result, null);
        assert.deepEqual(calls, ["route:true"]);
      }
      return;
    }
    assert.equal(member.result?.kind, "sign_in", reason);
    assert.ok(member.calls.includes("signin:user-1"));
    assert.deepEqual(
      stranger.result,
      later.has(reason)
        ? { kind: "checkout_unavailable", url: `${ORIGIN}/pricing` }
        : { kind: "checkout_help", url: `${ORIGIN}/login` },
      reason,
    );
    assert.deepEqual(
      member.calls,
      ["route:true", "user", "hmac", "held:true", "limit:signin:true", "signin:user-1"],
      reason,
    );
    // The payment is read after the route and the account, so one that lands
    // meanwhile is seen, and nothing on the way to this email can open a checkout.
    assert.deepEqual(stranger.calls, ["route:true", "hmac", "held:true", "reserve:true"], reason);
  });
  // The reason is logged for counting, with nothing about the person.
  const logged = () => {
    const lines = warned.mock.calls.map((call) => String(call.arguments));
    warned.mock.resetCalls();
    return lines;
  };
  assert.deepEqual(
    logged(),
    REASONS.flatMap((reason) =>
      reason === "suppressed" ? [] : [heldLine(reason), heldLine(reason)],
    ),
  );
  const after = { classicSells: () => false, ...NO_ACCOUNT };
  await plan({ kind: "existing_cb_account" }, after);
  await plan({ kind: "cb_new" }, { ...after, intentStoreReady: async () => false });
  await planSignupStartEmail(
    {
      emailNormalized: EMAIL,
      plan: "annual",
      team: { interval: "annual", quantity: 5 },
      origin: ORIGIN,
    },
    fakeDeps({ kind: "rails", reason: "former_address" }, after).deps,
  );
  assert.deepEqual(logged(), [
    heldLine("account_moved"),
    heldLine("intent_store_missing"),
    heldLine("former_address", "yes"),
  ]);
});

void test("before the switch, someone with an account on a moved address gets a sign-in link", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { result } = await plan({ kind: "rails", reason: "former_address" });
  assert.equal(result?.kind, "sign_in");
});

void test("a failed account read keeps the window open, and a failed log line keeps the email", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const unreadable = fakeDeps(
    { kind: "rails", reason: "live_rails_subscription" },
    {
      classicSells: () => false,
      existingUserId: async () => {
        throw new Error("read failed");
      },
    },
  );
  await assert.rejects(
    planSignupStartEmail(
      { emailNormalized: EMAIL, plan: "annual", origin: ORIGIN },
      unreadable.deps,
    ),
    /read failed/,
  );
  assert.equal(
    unreadable.calls.some((call) => call.startsWith("reserve")),
    false,
  );
  warn.mock.mockImplementation(() => {
    throw new Error("log failed");
  });
  assert.equal((await heldAfterSwitch("former_address", NO_ACCOUNT)).result?.kind, "checkout_help");
});

void test("a held start mails one inbox once per window, and a refusal mints nothing", async (t) => {
  t.mock.method(console, "warn", () => {});
  const full = { reserveSend: async () => false, ...NO_ACCOUNT };
  assert.equal((await heldAfterSwitch("live_rails_subscription", full)).result, null);
  // Before the switch too, for an address a member was moved off.
  assert.equal((await plan({ kind: "rails", reason: "former_address" }, full)).result, null);
});

const markersDown = async () => {
  throw new Error("marker store down");
};
void test("a held member's sign-in link counts with their others, and no other window holds it back", async (t) => {
  t.mock.method(console, "warn", () => {});
  const ask = (overrides: Partial<SignupStartPlanDeps>) =>
    mapInOrder(
      [
        () => heldAfterSwitch("live_rails_subscription", overrides),
        () => plan({ kind: "rails", reason: "former_address" }, overrides),
      ],
      (start) => start(),
    );
  for (const { result } of await ask({ reserveSend: markersDown }))
    assert.equal(result?.kind, "sign_in");
  for (const { result, calls } of await ask({ allowEmail: async (kind) => kind !== "signin" })) {
    assert.equal(result, null);
    assert.deepEqual(linksMinted(calls), []);
  }
});

void test("when their account can't be read, someone who has paid still hears that we have it", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const unread = () =>
    warn.mock.calls
      .map(({ arguments: [line] }) => String(line))
      .filter((line) => line.includes("signup-account-unread"));
  const unreadable = {
    existingUserId: async () => {
      throw new Error(`account read failed for ${EMAIL}`);
    },
  };
  const starts = [
    (overrides: Partial<SignupStartPlanDeps>) =>
      heldAfterSwitch("live_rails_subscription", { ...unreadable, ...overrides }),
    (overrides: Partial<SignupStartPlanDeps>) =>
      plan({ kind: "existing_cb_account" }, { ...unreadable, ...overrides }),
  ];
  await mapInOrder(starts, async (start) => {
    const { result } = await start({ hasHeldPayment: async () => true });
    assert.deepEqual(result, { kind: "payment_received" });
    // The failed read is logged without its message, which can hold an address.
    assert.deepEqual(unread(), [
      '[egghead-subscriptions] warning=signup-account-unread {"code":"other"}',
    ]);
    warn.mock.resetCalls();
    // Not paid: the start fails as before, with nothing sent or counted.
    const counted: string[] = [];
    await assert.rejects(
      start({
        allowEmail: async (kind) => {
          counted.push(kind);
          return true;
        },
        reserveSend: async () => {
          counted.push("reserve");
          return true;
        },
      }),
      /account read failed/,
    );
    assert.deepEqual(counted, []);
  });
});

void test("a failed log line keeps the payment note", async (t) => {
  t.mock.method(console, "warn", () => {
    throw new Error("log failed");
  });
  const { result } = await plan(
    { kind: "existing_cb_account" },
    {
      existingUserId: async () => {
        throw new Error("account read failed");
      },
      hasHeldPayment: async () => true,
    },
  );
  assert.deepEqual(result, { kind: "payment_received" });
});

/** Delivery makes the account and closes the order after the first account read. */
const finishing = () => {
  let reads = 0;
  return { existingUserId: async () => (++reads === 1 ? null : "user-1") };
};
void test("an order finished between the two reads gets a sign-in link, not a note that they can't buy", async (t) => {
  t.mock.method(console, "warn", () => {});
  await mapInOrder(
    [
      () => heldAfterSwitch("index_unavailable", finishing()),
      () => heldAfterSwitch("live_rails_subscription", finishing()),
      () => plan({ kind: "existing_cb_account" }, finishing()),
    ],
    async (start) => {
      const { result, calls } = await start();
      assert.equal(result?.kind, "sign_in");
      assert.equal(
        calls.some((call) => call.startsWith("reserve")),
        false,
      );
    },
  );
});

/** The first account read finds nobody, and the second one fails. */
const failingSecond = () => {
  let reads = 0;
  return async () => {
    if (++reads === 1) return null;
    throw new Error("account read failed");
  };
};
void test("a second account read that fails sends nothing and counts nothing", async (t) => {
  t.mock.method(console, "warn", () => {});
  const counted: string[] = [];
  const counting = {
    allowEmail: async (kind: string) => {
      counted.push(kind);
      return true;
    },
    reserveSend: async () => {
      counted.push("reserve");
      return true;
    },
  };
  await mapInOrder(
    [
      () =>
        heldAfterSwitch("live_rails_subscription", {
          ...counting,
          existingUserId: failingSecond(),
        }),
      () => plan({ kind: "existing_cb_account" }, { ...counting, existingUserId: failingSecond() }),
    ],
    (start) => assert.rejects(start(), /account read failed/),
  );
  assert.deepEqual(counted, []);
});

void test("someone who paid just before the checkout limit refused them hears that we have it", async () => {
  let reads = 0;
  const { result, calls } = await plan(
    { kind: "cb_new" },
    {
      hasHeldPayment: async () => (reads += 1) > 1,
      allowEmail: async (kind) => kind !== "checkout",
    },
  );
  assert.deepEqual(result, { kind: "payment_received" });
  assert.deepEqual(linksMinted(calls), []);
});

void test("every link outlives the window that limits it, so the last one always works", () => {
  // The login page's is checked on the real row (login-only-canary.mysql.ts).
  for (const life of [SIGNIN_LINK_TTL_MS, SIGNUP_CHECKOUT_TOKEN_TTL_MS])
    assert.ok(life > LINK_WINDOW_MS);
});

void test("the note that we have their payment doesn't wait for another email's window, on any route", async (t) => {
  t.mock.method(console, "warn", () => {});
  const paid = { hasHeldPayment: async () => true };
  const used = { ...paid, reserveSend: async () => false };
  const routes: readonly (readonly [SignupRoute, Partial<SignupStartPlanDeps>])[] = [
    // They were told we can't open checkout, then paid in one that was still open.
    [
      { kind: "rails", reason: "live_rails_subscription" },
      { ...NO_ACCOUNT, classicSells: () => false },
    ],
    [{ kind: "rails", reason: "former_address" }, NO_ACCOUNT],
    [{ kind: "rails", reason: "flag_off" }, {}],
    [{ kind: "existing_cb_account" }, NO_ACCOUNT],
    [{ kind: "existing_cb_account" }, {}],
    [{ kind: "cb_new" }, {}],
    // Paid between the check and the link.
    [
      { kind: "cb_new" },
      {
        hasHeldPayment: async () => false,
        issueCheckoutLink: async () => ({ kind: "parked" }),
      },
    ],
  ];
  await mapInOrder(routes, async ([route, overrides]) => {
    const label = JSON.stringify(route);
    const asked: string[] = [];
    const send = (allow: boolean) => {
      asked.length = 0;
      return plan(route, {
        ...used,
        ...overrides,
        allowEmail: async (kind) => {
          asked.push(kind);
          return kind !== "payment" || allow;
        },
      });
    };
    assert.deepEqual((await send(true)).result, { kind: "payment_received" }, label);
    assert.equal(asked.at(-1), "payment", label);
    // It has a limit of its own, and past that nothing else goes instead.
    const over = await send(false);
    assert.equal(over.result, null, label);
    assert.equal(asked.at(-1), "payment", label);
    assert.deepEqual(linksMinted(over.calls), [], label);
    assert.equal(over.calls.includes("reserve:true"), false, label);
  });
});

void test("a team's payment note doesn't wait for another email's window either", async (t) => {
  t.mock.method(console, "warn", () => {});
  await mapInOrder([true, false], async (classicSells) => {
    const result = await planSignupStartEmail(
      {
        emailNormalized: EMAIL,
        plan: "annual",
        team: { interval: "annual", quantity: 5 },
        origin: ORIGIN,
      },
      fakeDeps(
        { kind: "rails", reason: "live_rails_subscription" },
        {
          classicSells: () => classicSells,
          hasHeldPayment: async () => true,
          reserveSend: async () => false,
        },
      ).deps,
    );
    assert.deepEqual(result, { kind: "payment_received" });
  });
});

void test("a payment that lands while the account is read is seen, before anything is sent", async (t) => {
  t.mock.method(console, "warn", () => {});
  await mapInOrder(["user-1", null], async (userId) => {
    let paid = false;
    const { result, calls } = await heldAfterSwitch("live_rails_subscription", {
      existingUserId: async () => {
        paid = true;
        return userId;
      },
      hasHeldPayment: async () => paid,
    });
    assert.deepEqual(result, { kind: "payment_received" });
    assert.deepEqual(linksMinted(calls), []);
  });
});

void test("after the switch, a missing store, a moved account and a held team all get a way forward", async (t) => {
  t.mock.method(console, "warn", () => {});
  const after = { classicSells: () => false };
  const missing = await plan(
    { kind: "cb_new" },
    { ...after, ...NO_ACCOUNT, intentStoreReady: async () => false },
  );
  assert.equal(missing.result?.kind, "checkout_unavailable");
  const moved = await plan(
    { kind: "cb_new" },
    { ...after, ...NO_ACCOUNT, issueCheckoutLink: async () => ({ kind: "fulfilled" }) },
  );
  assert.equal(moved.result?.kind, "checkout_help");
  const team = await planSignupStartEmail(
    {
      emailNormalized: EMAIL,
      plan: "annual",
      team: { interval: "annual", quantity: 5 },
      origin: ORIGIN,
    },
    fakeDeps({ kind: "rails", reason: "live_rails_subscription" }, after).deps,
  );
  assert.deepEqual(team, { kind: "team_support", url: `${ORIGIN}/checkout/support` });
});

void test("the held emails only speak for this request, and only the start can send them", async () => {
  const from = "egghead <x@egghead.example>";
  for (const kind of ["checkout_help", "checkout_unavailable"] as const) {
    const email = signupEmail({ kind, to: EMAIL, from, url: `${ORIGIN}/login` });
    // An earlier payment can still be arriving, so every word about charges is
    // about this request, which stopped before checkout.
    const charges = email.text.split(/(?<=[.?!])\s/).filter((line) => /charge|paid|pay/.test(line));
    assert.equal(charges.length, 1);
    assert.match(charges[0] ?? "", /for this request\.$/);
    assert.ok(email.text.includes("support@egghead.io"));
    assert.ok(email.html.includes("support@egghead.io"));
    for (const reason of [...REASONS, "suppress", "erase", "Rails", "index"])
      assert.equal(email.text.toLowerCase().includes(reason.toLowerCase()), false, reason);
  }
  // Fulfilment and its parks run after a payment, so they can't use either email.
  const root = new URL("../apps/web/src/", import.meta.url);
  const files = (await readdir(root, { recursive: true })).filter((file) => /\.tsx?$/.test(file));
  const users = await mapInOrder(files, async (file) =>
    /checkout_(?:help|unavailable)\b/.test(await readFile(new URL(file, root), "utf8"))
      ? [file]
      : [],
  );
  assert.deepEqual(users.flat().toSorted(), [
    "signup/native-signup-start.ts",
    "signup/signup-emails.ts",
  ]);
});

void test("a held invitee's email gives Support's address, no link and no reason", () => {
  for (const kind of ["team_invite_help", "team_invite_unavailable"] as const) {
    const email = signupEmail({ kind, to: EMAIL, from: "egghead <x@egghead.example>" });
    const everything = `${email.subject} ${email.text} ${email.html}`;
    assert.ok(email.text.includes("support@egghead.io"));
    assert.ok(email.html.includes("support@egghead.io"));
    assert.doesNotMatch(everything, /https?:|href=|token|charge|paid|account/i);
    for (const reason of [...REASONS, "suppress", "erase", "Rails", "index", "former", "moved"])
      assert.equal(everything.toLowerCase().includes(reason.toLowerCase()), false, reason);
  }
});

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
  assert.equal(linkCodeIn(checkout.hash), LINK);
  // Nothing a browser sends has the code.
  for (const url of urls) assert.equal(/[?&]t=/.test(url ?? ""), false);
  const signIn = new URL(urls[2] ?? "");
  assert.equal(signIn.pathname, "/signin/link");
  assert.equal(linkCodeIn(signIn.hash), "s".repeat(43));
  // The sign-in callback returns to the pricing page, never off-site.
  assert.equal(
    signIn.searchParams.get("next"),
    "/pricing?checkout=individual&plan=annual&resume=1",
  );
});

for (const [selection, query] of [
  ["coupon:Save_20-X", "coupon=Save_20-X"],
  ["ppp", "ppp=1"],
] as const) {
  void test(`signup keeps ${query} through sign-in and guest checkout`, async () => {
    const input = {
      emailNormalized: EMAIL,
      plan: "annual",
      origin: ORIGIN,
      quote: { selection, key: "b".repeat(64), interval: "annual", total: 2000 },
    } as const;
    const existing = fakeDeps({ kind: "existing_cb_account" });
    const fulfilled = fakeDeps(
      { kind: "cb_new" },
      { issueCheckoutLink: async () => ({ kind: "fulfilled" }) },
    );
    await mapInOrder([existing, fulfilled], async ({ deps }) => {
      const result = await planSignupStartEmail(input, deps);
      assert.ok(result?.kind === "sign_in");
      const link = new URL(result.url);
      assert.equal(link.pathname, "/signin/link");
      assert.equal(
        signInLinkNext(link.searchParams.get("next")),
        `/pricing?checkout=individual&plan=annual&resume=1&${query}`,
      );
    });
    const guest = await planSignupStartEmail(input, fakeDeps({ kind: "cb_new" }).deps);
    assert.ok(guest?.kind === "continue_checkout");
    assert.equal(guest.url, `${ORIGIN}/signup/checkout?plan=annual&${query}#t=${LINK}`);
  });
}

void test("both emailed links keep the lesson beside the offer, and a team's has none", async () => {
  const input = {
    emailNormalized: EMAIL,
    plan: "monthly",
    origin: ORIGIN,
    quote: { selection: "ppp", key: "a".repeat(64), interval: "monthly", total: 1375 },
    returnTo: "/courses/react/intro",
  } as const;
  const link = async (route: SignupRoute, extra: object = {}) => {
    const mail = await planSignupStartEmail({ ...input, ...extra }, fakeDeps(route).deps);
    const { searchParams } = new URL(urlOf(mail) ?? "");
    return Object.fromEntries(searchParams);
  };
  assert.deepEqual(await link({ kind: "cb_new" }), {
    plan: "monthly",
    ppp: "1",
    returnTo: "/courses/react/intro",
  });
  assert.deepEqual(await link({ kind: "existing_cb_account" }), {
    next: "/pricing?checkout=individual&plan=monthly&resume=1&returnTo=%2Fcourses%2Freact%2Fintro&ppp=1",
  });
  const team = { quote: undefined, team: { interval: "monthly", quantity: 5 } };
  const forTeam = await Promise.all([
    link({ kind: "cb_new" }, team),
    link({ kind: "existing_cb_account" }, team),
  ]);
  assert.match(forTeam[1]?.["next"] ?? "", /team/);
  for (const query of forTeam) assert.doesNotMatch(JSON.stringify(query), /returnTo/);
});

// The sign-in link is built on the sign-in origin (the one its click checks),
// never input.origin. Checkout and support links stay on input.origin.
const signInOrigin = async () => "https://auth.egghead.example";
void test("only the sign-in link is built on the sign-in origin", async () => {
  const input = { emailNormalized: EMAIL, plan: "annual", origin: ORIGIN } as const;
  const signIn = await planSignupStartEmail(
    input,
    fakeDeps({ kind: "existing_cb_account" }, { signInOrigin }).deps,
  );
  assert.equal(new URL(urlOf(signIn) ?? "").origin, "https://auth.egghead.example");
  const checkout = await planSignupStartEmail(
    input,
    fakeDeps({ kind: "cb_new" }, { signInOrigin }).deps,
  );
  assert.equal(new URL(urlOf(checkout) ?? "").origin, new URL(ORIGIN).origin);
});

void test("the Rails mail is the public classic pricing page: no email, id or query beyond the plan (Sol r2 a2)", async () => {
  await mapInOrder([null, "monthly", "quarterly", "annual"] as const, async (choice) => {
    const fake = fakeDeps({ kind: "rails", reason: "live_rails_subscription" });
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

void test("a parked paid intent gets a payment-received note with no link (Sol r2 a3); a vanished existing account gets the short note", async (t) => {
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
  t.mock.method(console, "warn", () => {});
  const vanished = await plan({ kind: "existing_cb_account" }, NO_ACCOUNT);
  assert.equal(vanished.result?.kind, "checkout_help");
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
  const press = "1799999999999-abc123";
  const accepted = (value: string) =>
    acceptSignupStart(form({ email: EMAIL, confirmed: "1", press: value }));
  assert.deepEqual(accepted(press), { ok: true, emailNormalized: EMAIL, press });
  // Without a usable name the request still counts, like one from an older page.
  for (const odd of ["", "short", "x".repeat(65), "1799999999999 abc"])
    assert.deepEqual(accepted(odd), { ok: true, emailNormalized: EMAIL });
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
  },
  team: "proceed" | "pending" | "paid" = "proceed",
  lost: {
    readonly taken?: string | null;
    readonly sent?: "sent" | "refused" | "throws";
    /** After a take: is the link still unspent with its offer lost? */
    readonly stillLost?: boolean;
  } | null = null,
) {
  const calls: string[] = [];
  let took = false;
  const deps: SignupCheckoutDeps = {
    lostOffer: async (token) => {
      if (lost) calls.push(`lost:${token === LINK}`);
      return lost !== null && (!took || lost.stillLost === true);
    },
    takeForReissue: async (token) => {
      calls.push(`take:${token === LINK}`);
      took = true;
      return lost?.taken === undefined ? EMAIL : lost.taken;
    },
    reissue: async (input) => {
      calls.push(`reissue:${input.emailNormalized === EMAIL}:${input.plan}:${input.quote.key}`);
      if (input.returnTo) calls.push(input.returnTo);
      if (lost?.sent === "throws") throw new Error("Postmark is unavailable");
      return lost?.sent ?? "sent";
    },
    settleTeam: async (token) => {
      calls.push(`team:${token === LINK}`);
      return team;
    },
    claim: async (token) => {
      calls.push(`claim:${token === LINK}`);
      return claimed;
    },
    repeat: async (token) => {
      calls.push(`repeat:${token === LINK}`);
      return null;
    },
    route: async (email) => {
      calls.push(`route:${email === EMAIL}`);
      return route;
    },
    restart: async (input) => {
      calls.push(`restart:${input.emailNormalized === EMAIL}:${input.plan}`);
      if (input.returnTo) calls.push(input.returnTo);
    },
    open: async (_claimed, selection) => {
      calls.push(`open:${selection.priceId}`);
      return open;
    },
    now: () => new Date("2026-12-15T12:00:00.000Z"),
  };
  return { calls, deps };
}

void test("checkout click: a native route opens its one session and redirects to Stripe", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" });
  assert.deepEqual(await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps), {
    kind: "redirect",
    url: "https://checkout.example/cs_test_1",
  });
  assert.deepEqual(calls, ["team:true", "claim:true", "route:true", "open:egghead-pro-monthly"]);
});

const QUOTE = { selection: "ppp", key: "a".repeat(64), interval: "monthly", total: 1375 } as const;
const lostClick = (
  offer: typeof QUOTE | "changed" | null = QUOTE,
  interval: "monthly" | "annual" = "monthly",
) => ({
  linkToken: LINK,
  selection: { ...SELECTION, plan: interval },
  offer: async () => offer,
});

void test("checkout click: a link that lost its offer is sent a new one, checked and closed first", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", {});
  assert.deepEqual(await continueSignupCheckout(lostClick(), deps), { kind: "check_email" });
  // Settled before the link is spent, and never claimed: its claim can't match.
  assert.deepEqual(calls, [
    "lost:true",
    "team:true",
    "take:true",
    `reissue:true:monthly:${QUOTE.key}`,
  ]);
});

void test("checkout click: a new email sent by the click keeps the lesson", async () => {
  const returnTo = "/lessons/intro~123";
  const lost = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", {});
  await continueSignupCheckout({ ...lostClick(), returnTo }, lost.deps);
  assert.equal(lost.calls.at(-1), returnTo);
  const moved = checkoutDeps({ kind: "existing_cb_account" });
  await continueSignupCheckout({ linkToken: LINK, selection: SELECTION, returnTo }, moved.deps);
  assert.equal(moved.calls.at(-1), returnTo);
});

void test("checkout click: a lost offer that no longer holds leaves the team checkout alone", async () => {
  await mapInOrder(
    [lostClick("changed"), lostClick(null), lostClick(QUOTE, "annual")],
    async (click) => {
      const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", {});
      assert.deepEqual(await continueSignupCheckout(click, deps), {
        kind: "refused",
        reason: "offer-changed",
      });
      assert.deepEqual(calls, ["lost:true"]);
    },
  );
});

void test("checkout click: a lost offer whose team checkout can't be settled, or was paid, sends nothing", async () => {
  await mapInOrder(
    [
      ["pending", "checkout-pending"],
      ["paid", "already-paid"],
    ] as const,
    async ([team, reason]) => {
      const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, team, {});
      assert.deepEqual(await continueSignupCheckout(lostClick(), deps), {
        kind: "refused",
        reason,
      });
      assert.deepEqual(calls, ["lost:true", "team:true"]);
    },
  );
});

void test("checkout click: when another click spent the lost-offer link first, this one sends nothing", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", {
    taken: null,
  });
  assert.deepEqual(await continueSignupCheckout(lostClick(), deps), {
    kind: "refused",
    reason: "checkout-pending",
  });
  // Read again: spent by the other click, so it really is pending.
  assert.deepEqual(calls, ["lost:true", "team:true", "take:true", "lost:true"]);
});

void test("checkout click: a lost-offer link that can't be taken and nobody spent says try again, not wait", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", {
    taken: null,
    stillLost: true,
  });
  assert.deepEqual(await continueSignupCheckout(lostClick(), deps), {
    kind: "refused",
    reason: "checkout-retry",
  });
  assert.deepEqual(calls, ["lost:true", "team:true", "take:true", "lost:true"]);
});

void test("checkout click: a new link that wasn't sent never says check your email, and a failure raises the alarm", async (t) => {
  const lines = t.mock.method(console, "error", () => {});
  await mapInOrder(["refused", "throws"] as const, async (sent) => {
    lines.mock.resetCalls();
    const { deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "proceed", { sent });
    assert.deepEqual(await continueSignupCheckout(lostClick(), deps), {
      kind: "refused",
      reason: "checkout-retry",
    });
    // The whole line: no cause beside it.
    assert.deepEqual(
      lines.mock.calls.map((call) => call.arguments),
      sent === "throws"
        ? [["[signup] Native signup new link failed alert=signup-new-link-failed"]]
        : [],
    );
  });
});

void test("checkout click: an unusable link touches nothing else", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, null);
  assert.deepEqual(await continueSignupCheckout({ linkToken: "x", selection: SELECTION }, deps), {
    kind: "link_invalid",
  });
  assert.deepEqual(calls, ["team:false", "claim:false", "repeat:false"]);
});

void test("checkout click: a team checkout that can't be settled yet waits, and the link is not spent", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "pending");
  assert.deepEqual(await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps), {
    kind: "refused",
    reason: "checkout-pending",
  });
  assert.deepEqual(calls, ["team:true"]);
});

void test("checkout click: a paid team order never opens a second checkout", async () => {
  const { calls, deps } = checkoutDeps({ kind: "cb_new" }, CLAIMED, undefined, "paid");
  assert.deepEqual(await continueSignupCheckout({ linkToken: LINK, selection: SELECTION }, deps), {
    kind: "refused",
    reason: "already-paid",
  });
  assert.deepEqual(calls, ["team:true"]);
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
    assert.deepEqual(calls, ["team:true", "claim:true", "route:true", "restart:true:monthly"]);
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
  assert.deepEqual(calls, ["team:true", "claim:true", "route:true", "open:egghead-pro-monthly"]);
});

void test("the same click again waits for the first one's page, but eight seconds in all", async () => {
  const opening = { state: "opening", emailNormalized: EMAIL } as const;
  /** The page is there from look `ready` on. Every look at the row takes `row` ms, and
   * every read of the session `stripe` ms and of the order `prices` ms, or its limit if
   * that comes first. */
  const wait = async (ready: number, row = 0, stripe = 0, prices = 0) => {
    let at = 1_000_000;
    let looks = 0;
    const limits: number[] = [];
    const orders: number[] = [];
    const unread: unknown[] = [];
    const late = new Error("Request timed out");
    const outcome = await repeatedSignupCheckout(SELECTION, {
      live: false,
      click: async () => {
        at += row;
        return ++looks < ready
          ? opening
          : {
              state: "open",
              emailNormalized: EMAIL,
              intentId: INTENT,
              sessionId: "cs_x",
              clickedAt: new Date(),
            };
      },
      retrieve: async (id, limitMs) => {
        limits.push(limitMs);
        at += Math.min(stripe, limitMs);
        if (stripe >= limitMs) throw late;
        return page(id);
      },
      order: async (_session, limitMs) => {
        orders.push(limitMs);
        at += Math.min(prices, limitMs);
        if (prices >= limitMs) throw late;
        return { priceId: SELECTION.priceId, stripePriceId: "price_x", country: "US" };
      },
      unread: (error) => unread.push(error),
      route: async () => ({ kind: "cb_new" }),
      pause: async (ms) => {
        at += ms;
      },
      clock: () => at,
    });
    // One report for a repeat that a read error left without an answer, none otherwise.
    const errors = outcome?.kind === "refused" && limits.length > 0 ? [late] : [];
    assert.deepEqual(unread, errors);
    return { outcome, looks, limits, orders, took: at - 1_000_000 };
  };
  const page = (id: string): SignupStripeSession => ({
    ...stripeSession(),
    id,
    url: "https://checkout.example/cs_x",
    status: "open",
    clientReferenceId: INTENT,
    metadataIntentId: INTENT,
    metadataPriceId: SELECTION.priceId,
    metadataStripePriceId: "price_x",
    totalCents: 2500,
    expiresAt: Date.now() / 1000 + CHECKOUT_SESSION_SECONDS,
  });
  const redirect = { kind: "redirect", url: "https://checkout.example/cs_x" };
  const pending = { kind: "refused", reason: "checkout-pending" };
  // Twice a second.
  assert.deepEqual(await wait(1), {
    outcome: redirect,
    looks: 1,
    limits: [2000],
    orders: [4000],
    took: 0,
  });
  assert.deepEqual(await wait(16), {
    outcome: redirect,
    looks: 16,
    limits: [500],
    orders: [500],
    took: 7500,
  });
  assert.deepEqual(await wait(17), {
    outcome: pending,
    looks: 16,
    limits: [],
    orders: [],
    took: 7500,
  });
  // Slow reads of the row and of Stripe count too.
  const slowRow = await wait(99, 600);
  assert.deepEqual(slowRow.outcome, pending);
  assert.equal(slowRow.took, 7 * 1100 - 500);
  const slowStripe = await wait(1, 0, 3100);
  assert.deepEqual(slowStripe.outcome, pending);
  assert.deepEqual(slowStripe.limits, [2000, 2000, 2000, 500]);
  assert.equal(slowStripe.took, 8000);
  // So do slow reads of the price and the product, with a limit of their own.
  const slowPrices = await wait(1, 0, 100, 5000);
  assert.deepEqual(slowPrices.outcome, pending);
  assert.deepEqual(slowPrices.orders, [4000, 3300]);
  assert.equal(slowPrices.took, 8000);
  // Even a look that starts too late asks for a limit Stripe's client accepts.
  assert.deepEqual((await wait(1, 9000.5, 0)).limits, [1]);
  assert.deepEqual((await wait(1, 6500.5, 0)).limits, [1499]);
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

// openSignupSession against a stateful fake: Stripe with real idempotency-key
// replay, and an intent row with the store's compare-and-set rules (the MySQL
// suite proves the store keeps them). Every test ends by counting the
// intent's payable sessions.
const MONTHLY: SignupCheckoutOrder = {
  priceId: "egghead-pro-monthly",
  stripePriceId: "price_monthly",
  country: "US",
};
const ANNUAL: SignupCheckoutOrder = {
  priceId: "egghead-pro-annual",
  stripePriceId: "price_annual",
  country: "US",
};
type IntentRow = {
  attempt: number;
  state: "started" | "opening" | "session_open";
  order: SignupCheckoutOrder | null;
  sessionId: string | null;
};

function stripeWorld(
  intent: IntentRow = { attempt: 1, state: "started", order: null, sessionId: null },
) {
  const sessions = new Map<string, SignupStripeSession>();
  type Sent = { order: SignupCheckoutOrder; expiresAt: number | undefined };
  const keys = new Map<string, Sent & { id: string }>();
  const log: string[] = [];
  let made = 0;
  let billingElsewhere = false;
  /** sessionExpiresAt, reserved before a create (reserveSignupSessionExpiry). */
  let deadline: number | null = null;
  const add = (patch: Partial<SignupStripeSession> & { id: string }) =>
    sessions.set(patch.id, {
      url: `https://checkout.stripe.com/c/pay/${patch.id}`,
      status: "open",
      clientReferenceId: INTENT,
      metadataIntentId: INTENT,
      metadataPriceId: MONTHLY.priceId,
      metadataStripePriceId: MONTHLY.stripePriceId,
      totalCents: 2500,
      expiresAt: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_SECONDS,
      paymentStarted: false,
      livemode: false,
      ...patch,
    });
  /** The claim's decision under the intent lock (claimSignupCheckoutLink). */
  const claim = (): ClaimedSignupCheckout => {
    const base = { ...CLAIMED, attempt: intent.attempt };
    if (intent.state === "session_open" && intent.sessionId)
      return { ...base, step: { kind: "reuse", sessionId: intent.sessionId } };
    if (intent.state === "opening")
      return {
        ...base,
        step: { kind: "recover", order: intent.order, ...(deadline ? { deadline } : {}) },
      };
    intent.attempt += 1;
    intent.state = "opening";
    intent.order = null;
    deadline = null;
    return { ...base, attempt: intent.attempt, step: { kind: "open" } };
  };
  const ports = (
    hooks: {
      beforeCreate?: () => Promise<void>;
      /** Runs as the close reaches Stripe: the buyer may pay first. */
      beforeExpire?: (id: string) => void;
      /** A builder that drops the expiry: Stripe then applies its own 24 hours. */
      dropsExpiry?: boolean;
      /** The close never reaches Stripe. */
      expireFails?: boolean;
    } = {},
  ): SignupSessionPorts => ({
    live: false,
    recoverSession: async (owner) => {
      // A paid session of any attempt comes first, as in findSignupSession.
      const paid = [...sessions.values()].find((session) => session.status === "complete");
      const id =
        paid?.id ?? keys.get(signupCheckoutIdempotencyKey(owner.intentId, owner.attempt))?.id;
      log.push(`lookup:${id ?? "none"}`);
      return id ? { id, paid: paid !== undefined } : null;
    },
    retrieve: async (id) => {
      const session = sessions.get(id);
      if (!session) throw new Error(`no such session ${id}`);
      return session;
    },
    create: async (owner, order, expiresAt) => {
      await hooks.beforeCreate?.();
      const key = signupCheckoutIdempotencyKey(owner.intentId, owner.attempt);
      const prior = keys.get(key);
      if (prior) {
        // Stripe refuses a replayed key with other parameters.
        assert.deepEqual(
          { order: prior.order, expiresAt: prior.expiresAt },
          { order, expiresAt },
          "replay must send the same request",
        );
        log.push(`replay:${owner.attempt}`);
        return prior.id;
      }
      // Stripe refuses a new session that would close within 30 minutes.
      if (expiresAt !== undefined && expiresAt < Date.now() / 1000 + 30 * 60)
        throw new Error("expires_at is under 30 minutes away");
      made += 1;
      const id = `cs_test_${made}`;
      add({
        id,
        ...(order.discountKey ? { discountKey: order.discountKey } : {}),
        metadataPriceId: order.priceId,
        metadataStripePriceId: order.stripePriceId,
        expiresAt:
          expiresAt && !hooks.dropsExpiry ? expiresAt : Math.floor(Date.now() / 1000) + 86_400,
      });
      keys.set(key, { order, expiresAt, id });
      log.push(`create:${owner.attempt}:${order.priceId}`);
      return id;
    },
    expire: async (id) => {
      if (hooks.expireFails) throw new Error("Stripe is unavailable");
      hooks.beforeExpire?.(id);
      const session = sessions.get(id);
      // Like the builder: a paid session reports `complete` untouched.
      if (session?.status === "complete") {
        log.push(`expire-found-paid:${id}`);
        return "complete";
      }
      if (session?.status === "expired") {
        log.push(`expire-found-expired:${id}`);
        return "expired";
      }
      // Builder never closes one that has a subscription or a payment.
      if (session?.paymentStarted) throw new Error("Membership payments are unavailable");
      assert.equal(session?.status, "open", "only an open session is expired");
      if (session) sessions.set(id, { ...session, status: "expired" });
      log.push(`expire:${id}`);
      return "expired";
    },
    billingElsewhere: async () => billingElsewhere,
    begin: async (from, condition) => {
      if (from.attempt !== intent.attempt || intent.state === "started") return null;
      if (condition === "unpinned" && (intent.state !== "opening" || intent.order)) return null;
      if (condition === "unsent" && (intent.state !== "opening" || deadline)) return null;
      intent.attempt += 1;
      intent.state = "opening";
      intent.order = null;
      deadline = null;
      log.push(`begin:${intent.attempt}`);
      return { ...from, attempt: intent.attempt, step: { kind: "open" } };
    },
    reserveExpiry: async (owner, at) => {
      if (owner.attempt !== intent.attempt || intent.state !== "opening" || deadline) return false;
      deadline = at;
      return true;
    },
    pin: async (owner, order) => {
      if (owner.attempt !== intent.attempt || intent.state !== "opening" || intent.order)
        return false;
      intent.order = order;
      return true;
    },
    record: async (owner, session) => {
      if (owner.attempt !== intent.attempt || intent.state !== "opening") return false;
      intent.state = "session_open";
      intent.sessionId = session.id;
      log.push(`record:${session.id}`);
      return true;
    },
    current: async () => (intent.state === "session_open" ? { sessionId: intent.sessionId } : null),
    alert: (code, id) => {
      log.push(`alert:${code}:${id}`);
    },
  });
  const payable = () => [...sessions.values()].filter((session) => session.status === "open");
  return {
    intent,
    sessions,
    log,
    add,
    claim,
    ports,
    payable,
    elsewhere: () => {
      billingElsewhere = true;
    },
    deadline: () => deadline,
    /** This attempt's create got no reply, `seconds` ago on Date.now's clock:
     * the reservation and any session it made carry the expiry it sent.
     * `landed` is that session's status now, null if none was made.
     */
    lost: (
      seconds: number,
      landed: SignupStripeSession["status"],
      {
        order = MONTHLY,
        reserved = true,
      }: { order?: SignupCheckoutOrder; reserved?: boolean } = {},
    ) => {
      const sent = Math.floor(Date.now() / 1000) - seconds;
      const at = sent + CHECKOUT_SESSION_SECONDS;
      intent.state = "opening";
      intent.order = order;
      deadline = reserved ? at : null;
      if (!landed) return;
      made += 1;
      add({
        id: "cs_test_1",
        // Sent without an expiry, it gets Stripe's own 24 hours.
        expiresAt: reserved ? at : sent + 86_400,
        status: landed,
        ...(order.discountKey ? { discountKey: order.discountKey } : {}),
      });
      keys.set(signupCheckoutIdempotencyKey(INTENT, intent.attempt), {
        order,
        expiresAt: reserved ? at : undefined,
        id: "cs_test_1",
      });
    },
  };
}
const outcome = (result: SignupCheckoutOpen) =>
  result.kind === "opened" ? `opened:${result.session.id}` : `refused:${result.reason}`;
/** A promise and the function that settles it. */
function gate() {
  const settle: { open?: () => void } = {};
  const shut = new Promise<void>((resolve) => {
    settle.open = resolve;
  });
  return { shut, open: () => settle.open?.() };
}

void test("open step: billing first, then pin, one create under this attempt, and a recorded session", async () => {
  const world = stripeWorld();
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.deepEqual(world.log, ["create:2:egghead-pro-monthly", "record:cs_test_1"]);
  assert.deepEqual(world.intent, {
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_1",
  });
  const elsewhere = stripeWorld();
  elsewhere.elsewhere();
  assert.equal(
    outcome(await openSignupSession(elsewhere.claim(), MONTHLY, elsewhere.ports())),
    "refused:billing-elsewhere",
  );
  assert.equal(elsewhere.intent.order, null);
  assert.deepEqual(elsewhere.log, []);
});

void test("p1: a claimant delayed before its pin finds its attempt replaced and creates nothing", async () => {
  const world = stripeWorld();
  const slow = world.claim();
  // A second click recovers the unpinned attempt at once: no grace window.
  const other = world.claim();
  assert.deepEqual(other.step, { kind: "recover", order: null });
  assert.equal(outcome(await openSignupSession(other, MONTHLY, world.ports())), "opened:cs_test_1");
  assert.equal(
    outcome(await openSignupSession(slow, MONTHLY, world.ports())),
    "refused:checkout-pending",
  );
  assert.deepEqual(world.log, ["begin:3", "create:3:egghead-pro-monthly", "record:cs_test_1"]);
  assert.equal(world.payable().length, 1);
});

void test("p1: a claimant delayed past a recovery that replayed its create gets the same session, recorded once", async () => {
  const world = stripeWorld();
  const slow = world.claim();
  const wait = gate();
  const paused = openSignupSession(slow, MONTHLY, world.ports({ beforeCreate: () => wait.shut }));
  // Let the slow click pin its order, then stall it before Stripe.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(world.intent.order, MONTHLY);
  const other = world.claim();
  assert.deepEqual(other.step, { kind: "recover", order: MONTHLY, deadline: world.deadline() });
  assert.equal(outcome(await openSignupSession(other, MONTHLY, world.ports())), "opened:cs_test_1");
  wait.open();
  assert.equal(outcome(await paused), "opened:cs_test_1");
  assert.deepEqual(world.log, ["create:2:egghead-pro-monthly", "record:cs_test_1", "replay:2"]);
  assert.equal(world.payable().length, 1);
});

void test("p1: a lost record closes the session just created and waits on the recorded one", async () => {
  const world = stripeWorld();
  const slow = world.claim();
  const wait = gate();
  const paused = openSignupSession(slow, MONTHLY, world.ports({ beforeCreate: () => wait.shut }));
  await new Promise((resolve) => setImmediate(resolve));
  // The other tab picked annual: it replays the pinned monthly create, closes
  // that session for its own plan, and opens annual on a new attempt.
  const other = world.claim();
  assert.equal(outcome(await openSignupSession(other, ANNUAL, world.ports())), "opened:cs_test_2");
  wait.open();
  // The slow click's create replays the (now closed) monthly session; its new
  // attempt loses to the other tab's, and it never closes the annual session.
  assert.equal(outcome(await paused), "refused:checkout-pending");
  assert.deepEqual(world.log, [
    "create:2:egghead-pro-monthly",
    "expire:cs_test_1",
    "begin:3",
    "create:3:egghead-pro-annual",
    "record:cs_test_2",
    "replay:2",
  ]);
  assert.deepEqual(
    world.payable().map((session) => session.id),
    ["cs_test_2"],
  );
});

void test("p1: a record lost to a session that fits this click reuses it, closing the duplicate", async () => {
  const world = stripeWorld({ attempt: 4, state: "opening", order: null, sessionId: null });
  world.add({ id: "cs_test_recorded" });
  const claimed = { ...CLAIMED, attempt: 4, step: { kind: "open" } } as const;
  const ports = world.ports({
    beforeCreate: async () => {
      // Another click records its own session on this attempt first.
      world.intent.state = "session_open";
      world.intent.sessionId = "cs_test_recorded";
    },
  });
  assert.equal(
    outcome(await openSignupSession(claimed, MONTHLY, ports)),
    "opened:cs_test_recorded",
  );
  assert.deepEqual(world.log, ["create:4:egghead-pro-monthly", "expire:cs_test_1"]);
  assert.deepEqual(
    world.payable().map((session) => session.id),
    ["cs_test_recorded"],
  );
});

void test("p2: recovery replays the attempt's own key with its pinned order and reserved expiry; no lookup", async () => {
  const world = stripeWorld();
  const first = world.claim();
  assert.equal(outcome(await openSignupSession(first, MONTHLY, world.ports())), "opened:cs_test_1");
  // The recorded state is lost (as if the record never landed): replay only.
  world.intent.state = "opening";
  world.intent.sessionId = null;
  const again = world.claim();
  assert.deepEqual(again.step, { kind: "recover", order: MONTHLY, deadline: world.deadline() });
  assert.equal(outcome(await openSignupSession(again, MONTHLY, world.ports())), "opened:cs_test_1");
  assert.deepEqual(world.log.slice(-2), ["replay:2", "record:cs_test_1"]);
  assert.equal(world.payable().length, 1);
});

const inMinutes = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;

/** Stripe refuses a create whose expiry is under 30 minutes away. A create
 * carries its reserved 35 minutes, so a lost one can land for 5 minutes. Each
 * click below comes `seconds` after a create whose reply was lost.
 */
const T0 = Date.UTC(2027, 0, 5, 12);
const clickAfter = async (
  t: TestContext,
  seconds: number,
  landed: SignupStripeSession["status"],
) => {
  t.mock.method(Date, "now", () => T0);
  const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
  world.lost(seconds, landed);
  const result = outcome(await openSignupSession(world.claim(), MONTHLY, world.ports()));
  return { world, result };
};

for (const [seconds, landed, result, log] of [
  // Under 300 s Stripe still takes the create: replay its key, landed or not.
  [0, "open", "opened:cs_test_1", ["replay:2", "record:cs_test_1"]],
  [299, "open", "opened:cs_test_1", ["replay:2", "record:cs_test_1"]],
  [299, null, "opened:cs_test_1", ["create:2:egghead-pro-monthly", "record:cs_test_1"]],
  // From 300 s only a lookup: a session that landed is used.
  [300, "open", "opened:cs_test_1", ["lookup:cs_test_1", "record:cs_test_1"]],
  [359, "open", "opened:cs_test_1", ["lookup:cs_test_1", "record:cs_test_1"]],
  [360, "open", "opened:cs_test_1", ["lookup:cs_test_1", "record:cs_test_1"]],
  // None yet: one accepted at the last moment may not be listed. Wait to 360 s.
  [300, null, "refused:checkout-pending", ["lookup:none"]],
  [359, null, "refused:checkout-pending", ["lookup:none"]],
  // Then none can come: a new attempt, long before the reserved expiry itself.
  [
    360,
    null,
    "opened:cs_test_1",
    ["lookup:none", "begin:3", "create:3:egghead-pro-monthly", "record:cs_test_1"],
  ],
  // Past that expiry, the session that landed has closed itself.
  [
    CHECKOUT_SESSION_SECONDS,
    "expired",
    "opened:cs_test_2",
    ["lookup:cs_test_1", "begin:3", "create:3:egghead-pro-monthly", "record:cs_test_2"],
  ],
] as const)
  void test(`replay window: ${seconds} s after a create that ${landed ? `landed, now ${landed}` : "never landed"}`, async (t) => {
    const click = await clickAfter(t, seconds, landed);
    assert.equal(click.result, result);
    assert.deepEqual(click.world.log, log);
    assert.equal(click.world.payable().length, result === "refused:checkout-pending" ? 0 : 1);
  });

void test("a full-price row pinned before reserved expiries replays its own key as sent, even with that create in flight", async () => {
  const world = stripeWorld({ attempt: 2, state: "opening", order: MONTHLY, sessionId: null });
  const old = { ...CLAIMED, attempt: 2, step: { kind: "open" } } as const;
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  // No new attempt and no lookup. The old create lands late: the fake checks it
  // carries the same request, and it gets the same session.
  assert.equal(await world.ports().create(old, MONTHLY, undefined), "cs_test_1");
  assert.deepEqual(world.log, ["create:2:egghead-pro-monthly", "record:cs_test_1", "replay:2"]);
  assert.equal(world.intent.attempt, 2);
  assert.equal(world.deadline(), null);
  assert.equal(world.payable().length, 1);
});

// Guest discounts reached main in PR 212 with the reservation already ahead of
// the create, so a discounted row without an expiry was never sent. The click
// looks for a session anyway, and one that exists wins over that reasoning.
const DISCOUNTED = { ...MONTHLY, discountKey: "a".repeat(64) };
for (const [name, landed, selected, result, attempt, log] of [
  [
    "open, same offer: reused",
    "open",
    DISCOUNTED,
    "opened:cs_test_1",
    2,
    ["lookup:cs_test_1", "record:cs_test_1"],
  ],
  [
    "open, another offer: closed before the new attempt",
    "open",
    MONTHLY,
    "opened:cs_test_2",
    3,
    [
      "lookup:cs_test_1",
      "expire:cs_test_1",
      "begin:3",
      "create:3:egghead-pro-monthly",
      "record:cs_test_2",
    ],
  ],
  ["paid: already paid", "complete", MONTHLY, "refused:already-paid", 2, ["lookup:cs_test_1"]],
] as const)
  void test(`a discounted row without an expiry whose session landed is looked up first, ${name}`, async () => {
    const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
    world.lost(90, landed, { order: DISCOUNTED, reserved: false });
    const claimed = world.claim();
    assert.deepEqual(claimed.step, { kind: "recover", order: DISCOUNTED });
    assert.equal(outcome(await openSignupSession(claimed, selected, world.ports())), result);
    assert.deepEqual(world.log, log);
    assert.equal(world.intent.attempt, attempt);
    assert.equal(world.payable().length, landed === "open" ? 1 : 0);
  });

void test("a discounted row whose old session cannot be closed gets no second one", async () => {
  const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
  world.lost(90, "open", { order: DISCOUNTED, reserved: false });
  const failing = world.ports({ expireFails: true });
  await assert.rejects(openSignupSession(world.claim(), MONTHLY, failing), /unavailable/);
  assert.deepEqual(world.log, ["lookup:cs_test_1"]);
  assert.equal(world.intent.attempt, 2);
  assert.equal(world.payable().length, 1);
});

// The reply to a create that landed can be lost, and look too near by the time
// Stripe's clock is read. So a retry never means that nothing landed.
for (const [landed, seconds, attempt, log] of [
  [true, 120, 2, ["replay:2", "record:cs_test_1"]],
  [true, 330, 2, ["lookup:cs_test_1", "record:cs_test_1"]],
  [true, 400, 2, ["lookup:cs_test_1", "record:cs_test_1"]],
  [false, 120, 2, ["create:2:egghead-pro-monthly", "record:cs_test_1"]],
  [false, 360, 3, ["lookup:none", "begin:3", "create:3:egghead-pro-monthly", "record:cs_test_1"]],
] as const)
  void test(`a retry whose create ${landed ? "landed" : "never landed"} opens one session ${seconds} s later, on attempt ${attempt}`, async (t) => {
    const clock = t.mock.method(Date, "now", () => T0);
    const world = stripeWorld();
    const ports = world.ports();
    const late: SignupSessionPorts = {
      ...ports,
      create: async (...sent) => {
        if (landed) await ports.create(...sent);
        return { kind: "refused", reason: "checkout-retry" };
      },
    };
    assert.equal(
      outcome(await openSignupSession(world.claim(), MONTHLY, late)),
      "refused:checkout-retry",
    );
    // Still this attempt, reserved and pinned.
    assert.deepEqual(world.intent, {
      attempt: 2,
      state: "opening",
      order: MONTHLY,
      sessionId: null,
    });
    assert.equal(world.deadline(), T0 / 1000 + CHECKOUT_SESSION_SECONDS);
    world.log.length = 0;
    clock.mock.mockImplementation(() => T0 + seconds * 1000);
    assert.equal(
      outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
      "opened:cs_test_1",
    );
    assert.deepEqual(world.log, log);
    assert.equal(world.intent.attempt, attempt);
    assert.equal(world.payable().length, 1);
  });

void test("a lookup that finds an earlier attempt's paid session is already paid, and changes nothing", async (t) => {
  t.mock.method(Date, "now", () => T0);
  const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
  world.lost(400, null);
  // Attempt 1's session closed at another time than attempt 2 reserved.
  world.add({ id: "cs_test_first", status: "complete", expiresAt: T0 / 1000 - 60 });
  const before = { ...world.intent };
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "refused:already-paid",
  );
  assert.deepEqual(world.log, ["lookup:cs_test_first"]);
  assert.deepEqual(world.intent, before);
  assert.deepEqual([before.attempt, before.sessionId], [2, null]);
  assert.equal(world.payable().length, 0);
});

void test("a discounted order pinned without an expiry was never sent: taken over, and the slow click cannot reserve", async () => {
  const pinned = DISCOUNTED;
  const world = stripeWorld({ attempt: 2, state: "opening", order: pinned, sessionId: null });
  const slow = { ...CLAIMED, attempt: 2, step: { kind: "open" } } as const;
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.deepEqual(world.log, [
    "lookup:none",
    "begin:3",
    "create:3:egghead-pro-monthly",
    "record:cs_test_1",
  ]);
  assert.equal(world.intent.attempt, 3);
  assert.equal(await world.ports().reserveExpiry(slow, inMinutes(31)), false);
  assert.equal(world.payable().length, 1);
});

void test("a click that dies between reserving and pinning is replaced at once", async () => {
  const world = stripeWorld();
  const slow = world.claim();
  assert.equal(await world.ports().reserveExpiry(slow, inMinutes(31)), true);
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.equal(world.intent.attempt, 3);
  assert.equal(await world.ports().pin(slow, MONTHLY), false);
});

void test("a session that did not take the reserved expiry is alerted, closed and never recorded", async () => {
  const world = stripeWorld();
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports({ dropsExpiry: true }))),
    "refused:checkout-closed",
  );
  assert.deepEqual(world.log, [
    "create:2:egghead-pro-monthly",
    "alert:signup-session-expiry-mismatch:cs_test_1",
    "expire:cs_test_1",
  ]);
  assert.deepEqual([world.intent.state, world.intent.sessionId], ["opening", null]);
  assert.equal(world.payable().length, 0);
  // Once the builder applies it, the next click opens a new attempt.
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_2",
  );
  assert.equal(world.payable().length, 1);
});

void test("a mismatched session that cannot be closed is alerted, never recorded, and closed by the next click", async () => {
  const world = stripeWorld();
  const failing = world.ports({ dropsExpiry: true, expireFails: true });
  await assert.rejects(openSignupSession(world.claim(), MONTHLY, failing), /unavailable/);
  const alert = "alert:signup-session-expiry-mismatch:cs_test_1";
  assert.deepEqual(world.log, ["create:2:egghead-pro-monthly", alert]);
  assert.deepEqual([world.intent.state, world.intent.sessionId], ["opening", null]);
  assert.equal(world.payable().length, 1);
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "refused:checkout-closed",
  );
  assert.deepEqual(world.log.slice(2), ["replay:2", alert, "expire:cs_test_1"]);
  assert.equal(world.payable().length, 0);
  // A third click is not stuck: it finds that one expired and opens another.
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_2",
  );
  assert.equal(world.intent.attempt, 3);
  assert.equal(world.payable().length, 1);
});

void test("a looked-up session with another expiry is refused too; one paid as it closes is already paid", async (t) => {
  t.mock.method(Date, "now", () => T0);
  const lookedUp = () => {
    const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
    world.lost(330, "open");
    world.add({ id: "cs_test_1", expiresAt: T0 / 1000 + 86_400 });
    return world;
  };
  const open = lookedUp();
  assert.equal(
    outcome(await openSignupSession(open.claim(), MONTHLY, open.ports())),
    "refused:checkout-closed",
  );
  assert.equal(open.payable().length, 0);
  assert.equal(open.intent.sessionId, null);
  const paid = lookedUp();
  const paysNow = (id: string) => paid.add({ id, status: "complete" });
  assert.equal(
    outcome(await openSignupSession(paid.claim(), MONTHLY, paid.ports({ beforeExpire: paysNow }))),
    "refused:already-paid",
  );
  // Alerted, and left unrecorded: the delivery fulfils from `opening` (the
  // fulfilment suite), and the daily release counts it if none comes.
  assert.deepEqual(paid.log, [
    "lookup:cs_test_1",
    "alert:signup-session-expiry-mismatch:cs_test_1",
    "expire-found-paid:cs_test_1",
  ]);
  assert.deepEqual(
    [paid.intent.state, paid.intent.attempt, paid.intent.sessionId],
    ["opening", 2, null],
  );
});

void test("p2: a replay that finds the session paid is already paid; one that finds it expired opens a new attempt", async () => {
  const paid = stripeWorld();
  await openSignupSession(paid.claim(), MONTHLY, paid.ports());
  paid.sessions.set("cs_test_1", {
    ...(paid.sessions.get("cs_test_1") ?? stripeSession()),
    status: "complete",
  });
  paid.intent.state = "opening";
  assert.equal(
    outcome(await openSignupSession(paid.claim(), MONTHLY, paid.ports())),
    "refused:already-paid",
  );
  const expired = stripeWorld();
  await openSignupSession(expired.claim(), MONTHLY, expired.ports());
  expired.sessions.set("cs_test_1", {
    ...(expired.sessions.get("cs_test_1") ?? stripeSession()),
    status: "expired",
  });
  expired.intent.state = "opening";
  assert.equal(
    outcome(await openSignupSession(expired.claim(), MONTHLY, expired.ports())),
    "opened:cs_test_2",
  );
  assert.equal(expired.payable().length, 1);
});

void test("p3: a recorded session with another intent's metadata is closed and refused, never left payable", async () => {
  const world = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_x",
  });
  world.add({ id: "cs_test_x", metadataIntentId: "99999999-2222-4333-8444-555555555555" });
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "refused:needs-support",
  );
  assert.deepEqual(world.log, ["expire:cs_test_x", "alert:signup-session-mismatch:cs_test_x"]);
  assert.equal(world.payable().length, 0);
  // One that does not name this intent is not ours to close: alert and refuse.
  const foreign = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_y",
  });
  foreign.add({ id: "cs_test_y", clientReferenceId: "someone-else" });
  assert.equal(
    outcome(await openSignupSession(foreign.claim(), MONTHLY, foreign.ports())),
    "refused:needs-support",
  );
  assert.deepEqual(foreign.log, ["alert:signup-session-mismatch:cs_test_y"]);
});

void test("p4: a recorded session for another plan is closed and the selected plan opens on a new attempt", async () => {
  const world = stripeWorld();
  await openSignupSession(world.claim(), ANNUAL, world.ports());
  const reuse = world.claim();
  assert.deepEqual(reuse.step, { kind: "reuse", sessionId: "cs_test_1" });
  assert.equal(outcome(await openSignupSession(reuse, MONTHLY, world.ports())), "opened:cs_test_2");
  assert.deepEqual(world.log.slice(2), [
    "expire:cs_test_1",
    "begin:3",
    "create:3:egghead-pro-monthly",
    "record:cs_test_2",
  ]);
  assert.equal(world.sessions.get("cs_test_2")?.metadataPriceId, MONTHLY.priceId);
  assert.equal(world.payable().length, 1);
  // The same plan reuses without touching Stripe's writes.
  const same = world.claim();
  assert.equal(outcome(await openSignupSession(same, MONTHLY, world.ports())), "opened:cs_test_2");
  assert.equal(world.log.length, 6);
});

void test("reuse step: paid is already paid; expired opens a new attempt, or waits if another click took it", async () => {
  const paid = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_p",
  });
  paid.add({ id: "cs_test_p", status: "complete" });
  assert.equal(
    outcome(await openSignupSession(paid.claim(), MONTHLY, paid.ports())),
    "refused:already-paid",
  );
  const expired = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_e",
  });
  expired.add({ id: "cs_test_e", status: "expired" });
  const claimed = expired.claim();
  assert.equal(
    outcome(await openSignupSession(claimed, MONTHLY, expired.ports())),
    "opened:cs_test_1",
  );
  // A second click with the same stale claim loses the begin: it waits.
  assert.equal(
    outcome(await openSignupSession(claimed, MONTHLY, expired.ports())),
    "refused:checkout-pending",
  );
  assert.equal(expired.payable().length, 1);
});

/** Attempt 2's recorded session, open with `left` seconds to go at T0. */
const recordedWith = (t: TestContext, left: number) => {
  t.mock.method(Date, "now", () => T0);
  const world = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_old",
  });
  world.add({ id: "cs_test_old", expiresAt: T0 / 1000 + left });
  return world;
};
const REPLACED = [
  "expire:cs_test_old",
  "begin:3",
  "create:3:egghead-pro-monthly",
  "record:cs_test_1",
];

for (const [name, left, reused] of [
  ["exactly ten minutes left", 600, true],
  ["a second under ten minutes left", 599, false],
  ["one second left", 1, false],
  // Made before 35-minute sessions, with plenty of its 24 hours to go.
  ["20 hours left", 20 * 3600, true],
] as const)
  void test(`reuse window: ${name} is ${reused ? "reused" : "closed, then replaced by a full 35 minutes"}`, async (t) => {
    const world = recordedWith(t, left);
    const result = await openSignupSession(world.claim(), MONTHLY, world.ports());
    assert.equal(outcome(result), reused ? "opened:cs_test_old" : "opened:cs_test_1");
    assert.deepEqual(world.log, reused ? [] : REPLACED);
    assert.equal(world.intent.attempt, reused ? 2 : 3);
    assert.equal(
      world.payable()[0]?.expiresAt,
      T0 / 1000 + (reused ? left : CHECKOUT_SESSION_SECONDS),
    );
    assert.equal(world.payable().length, 1);
  });

for (const [left, result, log] of [
  [600, "opened:cs_test_1", ["lookup:cs_test_1", "record:cs_test_1"]],
  [
    599,
    "opened:cs_test_2",
    [
      "lookup:cs_test_1",
      "expire:cs_test_1",
      "begin:3",
      "create:3:egghead-pro-monthly",
      "record:cs_test_2",
    ],
  ],
] as const)
  void test(`reuse window: a session found again after a lost reply, ${left} s left`, async (t) => {
    const click = await clickAfter(t, CHECKOUT_SESSION_SECONDS - left, "open");
    assert.equal(click.result, result);
    assert.deepEqual(click.world.log, log);
    assert.equal(click.world.payable().length, 1);
  });

void test("reuse window: a short session where a card was tried is reused as it is, never closed", async (t) => {
  const world = recordedWith(t, 120);
  world.add({ id: "cs_test_old", expiresAt: T0 / 1000 + 120, paymentStarted: true });
  const before = { ...world.intent };
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_old",
  );
  assert.deepEqual(world.log, []);
  assert.deepEqual(world.intent, before);
  assert.equal(world.sessions.size, 1);
});

void test("reuse window: a card declined between the read and the close creates nothing; the next click gets the page back", async (t) => {
  const world = recordedWith(t, 120);
  const before = { ...world.intent };
  const declines = (id: string) =>
    world.add({ id, expiresAt: T0 / 1000 + 120, paymentStarted: true });
  await assert.rejects(
    openSignupSession(world.claim(), MONTHLY, world.ports({ beforeExpire: declines })),
    /unavailable/,
  );
  assert.deepEqual(world.intent, before);
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_old",
  );
  assert.deepEqual(world.log, []);
  assert.deepEqual(world.intent, before);
  assert.equal(world.sessions.size, 1);
});

void test("reuse window: a short session found after a lost reply is recorded, not closed, if a card was tried", async (t) => {
  t.mock.method(Date, "now", () => T0);
  const world = stripeWorld({ attempt: 2, state: "started", order: null, sessionId: null });
  world.lost(CHECKOUT_SESSION_SECONDS - 120, "open");
  world.add({ id: "cs_test_1", expiresAt: T0 / 1000 + 120, paymentStarted: true });
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.deepEqual(world.log, ["lookup:cs_test_1", "record:cs_test_1"]);
  assert.equal(world.payable().length, 1);
});

void test("another price still tries to close a session where a card was tried, and creates nothing if refused", async (t) => {
  const world = recordedWith(t, 1200);
  world.add({ id: "cs_test_old", expiresAt: T0 / 1000 + 1200, paymentStarted: true });
  const before = { ...world.intent };
  await assert.rejects(openSignupSession(world.claim(), ANNUAL, world.ports()), /unavailable/);
  assert.deepEqual(world.intent, before);
  assert.equal(world.sessions.size, 1);
});

void test("reuse window: a buyer who pays as the session is closed is already paid; nothing is created", async (t) => {
  const world = recordedWith(t, 120);
  const before = { ...world.intent };
  const paysNow = (id: string) => world.add({ id, status: "complete" });
  assert.equal(
    outcome(
      await openSignupSession(world.claim(), MONTHLY, world.ports({ beforeExpire: paysNow })),
    ),
    "refused:already-paid",
  );
  assert.deepEqual(world.log, ["expire-found-paid:cs_test_old"]);
  assert.deepEqual(world.intent, before);
  assert.equal(world.sessions.size, 1);
});

for (const closed of [false, true])
  void test(`reuse window: a close that fails, though Stripe ${closed ? "did close it" : "never got it"}, creates nothing; the next click replaces it`, async (t) => {
    const world = recordedWith(t, 120);
    const before = { ...world.intent };
    const ports = world.ports();
    const failing: SignupSessionPorts = {
      ...ports,
      expire: async (id) => {
        if (closed) await ports.expire(id);
        throw new Error("Stripe is unavailable");
      },
    };
    await assert.rejects(openSignupSession(world.claim(), MONTHLY, failing), /unavailable/);
    assert.deepEqual(world.intent, before);
    assert.equal(world.sessions.size, 1);
    assert.equal(
      outcome(await openSignupSession(world.claim(), MONTHLY, ports)),
      "opened:cs_test_1",
    );
    assert.deepEqual(world.log, REPLACED);
    assert.equal(world.payable().length, 1);
  });

void test("reuse window: two clicks at once close it, one opens the replacement and the other waits", async (t) => {
  const world = recordedWith(t, 120);
  const claims = [world.claim(), world.claim()];
  const results = await Promise.all(
    claims.map((claimed) => openSignupSession(claimed, MONTHLY, world.ports())),
  );
  assert.deepEqual(results.map(outcome).toSorted(), [
    "opened:cs_test_1",
    "refused:checkout-pending",
  ]);
  // Both saw it open. The second close finds it closed and begins nothing.
  assert.deepEqual(world.log, [
    "expire:cs_test_old",
    "expire-found-expired:cs_test_old",
    ...REPLACED.slice(1),
  ]);
  assert.equal(world.payable().length, 1);
});

void test("reuse window: a session another click has just recorded is used, never closed from here", async (t) => {
  t.mock.method(Date, "now", () => T0);
  const world = stripeWorld({ attempt: 4, state: "opening", order: null, sessionId: null });
  world.add({ id: "cs_test_recorded", expiresAt: T0 / 1000 + 120 });
  const claimed = { ...CLAIMED, attempt: 4, step: { kind: "open" } } as const;
  const ports = world.ports({
    beforeCreate: async () => {
      world.intent.state = "session_open";
      world.intent.sessionId = "cs_test_recorded";
    },
  });
  assert.equal(
    outcome(await openSignupSession(claimed, MONTHLY, ports)),
    "opened:cs_test_recorded",
  );
  assert.deepEqual(world.log, ["create:4:egghead-pro-monthly", "expire:cs_test_1"]);
});

void test("a session in the other Stripe mode is never used", async () => {
  const world = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_live",
  });
  world.add({ id: "cs_test_live", livemode: true });
  await assert.rejects(openSignupSession(world.claim(), MONTHLY, world.ports()));
});

function stripeSession(): SignupStripeSession {
  return {
    id: "cs_test_x",
    url: null,
    status: null,
    clientReferenceId: null,
    metadataIntentId: null,
    metadataPriceId: null,
    metadataStripePriceId: null,
    totalCents: null,
    expiresAt: 0,
    paymentStarted: false,
    livemode: false,
  };
}

void test("r3 p1: a recovery that saw no order waits once the claimant pins and records; one session", async () => {
  const world = stripeWorld();
  const claimant = world.claim();
  // A second click claims while the attempt is still unpinned...
  const recovery = world.claim();
  assert.deepEqual(recovery.step, { kind: "recover", order: null });
  // ...and before its begin, the claimant pins, creates and records.
  assert.equal(
    outcome(await openSignupSession(claimant, MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.equal(
    outcome(await openSignupSession(recovery, MONTHLY, world.ports())),
    "refused:checkout-pending",
  );
  assert.deepEqual(world.log, ["create:2:egghead-pro-monthly", "record:cs_test_1"]);
  assert.equal(world.intent.attempt, 2);
  assert.equal(world.payable().length, 1);
});

void test("r3 p2: a buyer who pays while the close is in flight is already paid; no new attempt", async () => {
  const world = stripeWorld();
  await openSignupSession(world.claim(), ANNUAL, world.ports());
  const reuse = world.claim();
  const paysNow = (id: string) => {
    const session = world.sessions.get(id);
    if (session) world.sessions.set(id, { ...session, status: "complete" });
  };
  assert.equal(
    outcome(await openSignupSession(reuse, MONTHLY, world.ports({ beforeExpire: paysNow }))),
    "refused:already-paid",
  );
  assert.deepEqual(world.log.slice(2), ["expire-found-paid:cs_test_1"]);
  assert.equal(world.intent.attempt, 2);
  assert.equal(world.sessions.size, 1);
});

void test("r3 p3: after a Stripe Price rotation the old session is closed and the new Price opens", async () => {
  const world = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_old",
  });
  // Same CB plan label, but created with the Price that was live before the rotation.
  world.add({ id: "cs_test_old", metadataStripePriceId: "price_monthly_before_rotation" });
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.deepEqual(world.log, [
    "expire:cs_test_old",
    "begin:3",
    "create:3:egghead-pro-monthly",
    "record:cs_test_1",
  ]);
  assert.equal(world.sessions.get("cs_test_1")?.metadataStripePriceId, MONTHLY.stripePriceId);
  assert.deepEqual(
    world.payable().map((session) => session.id),
    ["cs_test_1"],
  );
});

void test("r4 p4: an open session without a URL is closed before it is replaced", async () => {
  const world = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_nourl",
  });
  world.add({ id: "cs_test_nourl", url: null });
  assert.equal(
    outcome(await openSignupSession(world.claim(), MONTHLY, world.ports())),
    "opened:cs_test_1",
  );
  assert.deepEqual(world.log, [
    "expire:cs_test_nourl",
    "begin:3",
    "create:3:egghead-pro-monthly",
    "record:cs_test_1",
  ]);
  assert.deepEqual(
    world.payable().map((session) => session.id),
    ["cs_test_1"],
  );
  // Paid while closing: already paid, no new attempt.
  const paid = stripeWorld({
    attempt: 2,
    state: "session_open",
    order: MONTHLY,
    sessionId: "cs_test_nourl",
  });
  paid.add({ id: "cs_test_nourl", url: null });
  const paysNow = (id: string) => {
    const session = paid.sessions.get(id);
    if (session) paid.sessions.set(id, { ...session, status: "complete" });
  };
  assert.equal(
    outcome(await openSignupSession(paid.claim(), MONTHLY, paid.ports({ beforeExpire: paysNow }))),
    "refused:already-paid",
  );
  assert.equal(paid.intent.attempt, 2);
});

// PR 172 H3: users.email folds accents and case under utf8mb4_0900_ai_ci.
const NON_ASCII = {
  accent: "jos\u00e9@example.invalid",
  "sharp s": "stra\u00dfe@example.invalid",
  "full-width": "\uff4a\uff4f\uff53\uff45@example.invalid",
  "IDN domain": "jose@ex\u00e4mple.invalid",
} as const;
/** Non-ASCII as typed, ASCII once lowercased or nearly so (Sol, PR 172 fix r1). */
const LOWERS_TO_ASCII = {
  "Kelvin sign": "\u212Aelvin@example.invalid",
  "dotted capital I": "\u0130nfo@example.invalid",
} as const;

void test("PR 172 fix r1: the start judges ASCII on the address as typed, not once lowercased", () => {
  assert.equal("\u212Aelvin@example.invalid".toLowerCase(), "kelvin@example.invalid");
  for (const [label, address] of Object.entries(LOWERS_TO_ASCII))
    for (const typed of [address, `  ${address} `])
      assert.deepEqual(
        acceptSignupStart(form({ email: typed, confirmed: "1" })),
        { ok: false, error: "invalid-email" },
        label,
      );
  // Surrounding whitespace on an ASCII address is still trimmed and accepted.
  assert.deepEqual(
    acceptSignupStart(form({ email: "  Kelvin@Example.Invalid ", confirmed: "1" })),
    {
      ok: true,
      emailNormalized: "kelvin@example.invalid",
    },
  );
});

void test("PR 172 H3: the start refuses every non-ASCII address with the same field error and sends nothing", async () => {
  for (const [label, address] of Object.entries(NON_ASCII)) {
    assert.equal(isAsciiEmail(address), false, label);
    assert.deepEqual(
      acceptSignupStart(form({ email: address, confirmed: "1" })),
      { ok: false, error: "invalid-email" },
      label,
    );
  }
  // The punycode form of an IDN domain is ASCII, and stays a valid start.
  assert.deepEqual(
    acceptSignupStart(form({ email: "jose@xn--exmple-cua.invalid", confirmed: "1" })),
    {
      ok: true,
      emailNormalized: "jose@xn--exmple-cua.invalid",
    },
  );
  // Defence in depth: a non-ASCII address that reached the planner routes
  // nowhere, mints nothing and gets no mail.
  const minted: string[] = [];
  await mapInOrder(Object.values(NON_ASCII), async (address) => {
    await assert.rejects(
      planSignupStartEmail(
        { emailNormalized: address, plan: null, origin: "https://egghead.example" },
        {
          ...fakeDeps({ kind: "cb_new" }).deps,
          route: async (email) =>
            resolvePaidSignupRoute(
              { emailNormalized: email, now: Date.now() },
              {
                isSuppressed: async () => false,
                isLifted: async () => false,
                isFormerAddress: async () => false,
                cbUserExists: async () => true,
                railsIdHeldByOtherCbUser: async () => false,
                legacyIndex: {
                  lookup: async () => [],
                  newestCompletedRun: async () => null,
                  keyFingerprint: async () => "k",
                },
              },
            ),
          issueSignInLink: async () => {
            minted.push("sign-in");
            return "secret";
          },
          issueCheckoutLink: async () => {
            minted.push("checkout");
            return { kind: "issued", linkToken: "token" };
          },
        },
      ),
      TypeError,
    );
  });
  assert.deepEqual(minted, []);
});

void test("PR 172 H3: a stored address counts only when it is exactly the buyer's, case aside", () => {
  const buyer = "jose@example.invalid";
  assert.equal(storedEmailIs("jose@example.invalid", buyer), true);
  assert.equal(storedEmailIs("JOSE@Example.Invalid", buyer), true);
  for (const [label, stored] of Object.entries(NON_ASCII))
    assert.equal(
      storedEmailIs(stored, label === "sharp s" ? "strasse@example.invalid" : buyer),
      false,
      label,
    );
  // A non-ASCII buyer address never matches anything.
  assert.equal(storedEmailIs(NON_ASCII.accent, NON_ASCII.accent), false);
});

/** An auth pool whose user-by-email read returns these rows. */
const client = (rows: { id: string; email: string }[]) => ({
  execute: async () => [rows, []] as const,
});

void test("PR 172 H3: the start's sign-in link names an account only for the exact address", async () => {
  const buyer = "jose@example.invalid";
  await mapInOrder(Object.entries(NON_ASCII), async ([label, stored]) =>
    assert.equal(
      await existingUserId(
        client([{ id: "someone-else", email: stored }]),
        label === "sharp s" ? "strasse@example.invalid" : buyer,
      ),
      null,
      label,
    ),
  );
  assert.equal(
    await existingUserId(client([{ id: "u1", email: "JOSE@example.invalid" }]), buyer),
    "u1",
  );
  assert.equal(await existingUserId(client([{ id: "u1", email: buyer }]), buyer), "u1");
});

/** A test-mode Stripe whose second read sees `after`. */
const closer = (after: "complete" | "expired" | "open", expireOutcome: "refuse" | "expired") => {
  const calls: string[] = [];
  let reads = 0;
  return {
    calls,
    stripe: {
      checkout: {
        sessions: {
          retrieve: async (id: string) => {
            calls.push("retrieve");
            reads += 1;
            return { id, status: reads === 1 ? "open" : after };
          },
          expire: async (id: string) => {
            calls.push("expire");
            if (expireOutcome === "refuse") throw new Error("This Checkout Session is not open");
            return { id, status: "expired" };
          },
        },
      },
    },
  };
};

void test("PR 172 M1: a test-mode close refused because the buyer just paid reports paid, not an error", async () => {
  const paid = closer("complete", "refuse");
  assert.equal(await expireLocalSignupSession(paid.stripe, "cs_test_1"), "complete");
  assert.deepEqual(paid.calls, ["retrieve", "expire", "retrieve"]);
  const lapsed = closer("expired", "refuse");
  assert.equal(await expireLocalSignupSession(lapsed.stripe, "cs_test_1"), "expired");
  const stillOpen = closer("open", "refuse");
  await assert.rejects(expireLocalSignupSession(stillOpen.stripe, "cs_test_1"), /not open/);
  const closed = closer("open", "expired");
  assert.equal(await expireLocalSignupSession(closed.stripe, "cs_test_1"), "expired");
  assert.deepEqual(closed.calls, ["retrieve", "expire"]);
});

void test("M7: a start that finds its intent fulfilled since the route read mints no checkout link", async (t) => {
  t.mock.method(console, "warn", () => {});
  const signedIn = await plan(
    { kind: "cb_new" },
    { issueCheckoutLink: async () => ({ kind: "fulfilled" }) },
  );
  assert.equal(signedIn.result?.kind, "sign_in");
  assert.ok(signedIn.calls.includes("user"));
  assert.ok(signedIn.calls.includes("signin:user-1"));
  const moved = await plan(
    { kind: "cb_new" },
    { issueCheckoutLink: async () => ({ kind: "fulfilled" }), ...NO_ACCOUNT },
  );
  // Their membership is here under another address, so never a link to buy.
  assert.equal(moved.result?.kind, "checkout_help");
  assert.equal(
    moved.calls.some((call) => call.startsWith("signin")),
    false,
  );
});

const NOW_QUOTE = {
  selection: "ppp",
  key: "a".repeat(64),
  interval: "annual",
  total: 8250,
} as const;
const sendNow = (
  route: SignupRoute,
  status: string,
  overrides: Partial<SignupStartPlanDeps> = {},
) => {
  const fake = fakeDeps(route, overrides);
  const sent: string[] = [];
  return sendSignupStartNow(
    { emailNormalized: EMAIL, plan: "annual", quote: NOW_QUOTE, origin: ORIGIN },
    fake.deps,
    async (planned, to) => {
      sent.push(`${planned.kind}:${to === EMAIL}`);
      return { status };
    },
  ).then((result) => ({ result, sent, calls: fake.calls }));
};

void test("send now: a checkout link counts as sent only once delivery sent it", async () => {
  const sent = await sendNow({ kind: "cb_new" }, "sent");
  assert.equal(sent.result, "sent");
  assert.deepEqual(sent.sent, ["continue_checkout:true"]);
  // Where delivery is switched off it logs the mail instead: the same as sent.
  assert.equal((await sendNow({ kind: "cb_new" }, "suppressed")).result, "sent");
  assert.equal(sent.calls.includes("given back"), false);
  // An erased address, or a read-only beta: nothing went, so nothing counts.
  await mapInOrder(["erased", "disabled"], async (status) => {
    const none = await sendNow({ kind: "cb_new" }, status);
    assert.equal(none.result, "refused");
    assert.equal(none.calls.at(-1), "given back");
  });
});

const failsWith = (message: string) => () => Promise.reject(new Error(message));
const unanswered = async () => Promise.reject(new EmailUnansweredError("synthetic"));
void test("send now: an email that certainly didn't go isn't counted", async () => {
  const start = async (fail: () => Promise<never>, at: "link" | "delivery") => {
    const { deps, calls } = fakeDeps(
      { kind: "cb_new" },
      at === "link" ? { issueCheckoutLink: fail } : {},
    );
    await assert.rejects(
      sendSignupStartNow(
        { emailNormalized: EMAIL, plan: "annual", quote: NOW_QUOTE, origin: ORIGIN },
        deps,
        at === "delivery" ? fail : async () => ({ status: "sent" }),
      ),
      /synthetic/,
    );
    return calls.filter((call) => call === "given back" || call === "marked sent");
  };
  assert.deepEqual(await start(failsWith("synthetic"), "link"), ["given back"]);
  // Refused, or the mail service was never asked.
  assert.deepEqual(await start(failsWith("synthetic"), "delivery"), ["marked sent", "given back"]);
  // No answer: it may have gone.
  assert.deepEqual(await start(unanswered, "delivery"), ["marked sent"]);
});

const asked = (reply: () => Promise<Response>) =>
  askPostmark(reply).then(
    () => "sent",
    (error: unknown) => (error instanceof EmailUnansweredError ? "may have gone" : "didn't go"),
  );
void test("only the mail service's own refusal proves that an email it was asked for didn't go", async () => {
  const answers = [
    [200, "sent"],
    [401, "didn't go"],
    [406, "didn't go"],
    [408, "may have gone"],
    [422, "didn't go"],
    [429, "didn't go"],
    [500, "may have gone"],
    [503, "may have gone"],
  ] as const;
  await mapInOrder(answers, async ([status, expected]) => {
    assert.equal(await asked(async () => new Response(null, { status })), expected, `${status}`);
  });
  assert.equal(await asked(failsWith("socket hang up")), "may have gone");
});

void test("send now: any other route sends nothing here, and the buyer starts again from pricing", async () => {
  await mapInOrder(
    [
      { kind: "existing_cb_account" },
      { kind: "rails", reason: "suppressed" },
    ] satisfies SignupRoute[],
    async (route) => {
      const other = await sendNow(route, "sent");
      assert.equal(other.result, "refused");
      assert.deepEqual(other.sent, []);
      assert.equal(other.calls.at(-1), "given back");
    },
  );
  // Paid meanwhile: the payment note isn't sent from a checkout click either.
  const held = await sendNow({ kind: "cb_new" }, "sent", { hasHeldPayment: async () => true });
  assert.equal(held.result, "refused");
  assert.deepEqual(held.sent, []);
});

void test("send now: a held address gets neither checkout email from a click, on either site", async (t) => {
  t.mock.method(console, "warn", () => {});
  const held: readonly (readonly [SignupRoute, Partial<SignupStartPlanDeps>])[] = [
    ...REASONS.map((reason) => [{ kind: "rails", reason }, {}] as const),
    [{ kind: "existing_cb_account" }, {}],
    [{ kind: "cb_new" }, { intentStoreReady: async () => false }],
    // The address already had its one email in this window.
    [{ kind: "rails", reason: "former_address" }, { reserveSend: async () => false }],
    // Or its three checkout links, so this click can't have a discounted one either.
    [{ kind: "cb_new" }, { allowEmail: async () => false }],
  ];
  await mapInOrder([true, false], (classicSells) =>
    mapInOrder(held, async ([route, overrides]) => {
      const other = await sendNow(route, "sent", {
        ...NO_ACCOUNT,
        ...overrides,
        classicSells: () => classicSells,
      });
      assert.equal(other.result, "refused", JSON.stringify(route));
      assert.deepEqual(other.sent, [], JSON.stringify(route));
    }),
  );
});

void test("send now: the new link stores the offer the click checked", async () => {
  const quotes: unknown[] = [];
  const stored = await sendNow({ kind: "cb_new" }, "sent", {
    issueCheckoutLink: async (input) => {
      quotes.push(input.quote);
      return { kind: "issued", linkToken: LINK };
    },
  });
  assert.equal(stored.result, "sent");
  assert.deepEqual(quotes, [NOW_QUOTE]);
});
