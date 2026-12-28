// Sol r2 (auth, unverified): the signed-out start as production wires it.
// The real server action, sales and flag switches, deferral pipeline, route
// plan and email builder run; only Next's request plumbing, the database-backed
// route readers and the mail transport are fakes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { displayDiscount } from "../../src/subscriptions/discount-pricing";
import { EmailRefusedError } from "../../src/coursebuilder/email-delivery";
import { SendWindowError } from "../../src/coursebuilder/send-window";
import type { SignupStartPlanDeps } from "../../src/signup/native-signup-start";
import type { RailsRouteReason, SignupRoute } from "../../src/signup/signup-route";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

const EMAIL = "buyer-wired@example.invalid";
/** The marks take a moment to save, so a flow that doesn't wait for one shows. */
const save = () => new Promise((resolve) => setTimeout(resolve, 5));
const fixture = vi.hoisted(() => ({
  after: [] as (() => Promise<void>)[],
  events: [] as string[],
  sent: [] as { to: string; subject: string; text: string; html: string }[],
  route: { kind: "cb_new" } as SignupRoute,
  ready: true,
  held: false as boolean | "unreadable",
  classicSells: true,
  account: true,
  markerFails: false,
  deliveryFails: false,
  refused: false,
  linkFails: false,
  underLimit: true,
  presses: new Set<string>(),
  issue: vi.fn(),
  link: true,
  opened: vi.fn(),
  restarted: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (task: () => Promise<void>) => {
    fixture.events.push("after-scheduled");
    fixture.after.push(task);
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    fixture.events.push("response");
    throw new Error("redirect:" + path);
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/coursebuilder/login-only-canary", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isLoginOnlyCanary: () => true,
}));
vi.mock("../../src/subscriptions/configuration", () => ({
  subscriptionCheckoutReady: () => fixture.ready,
  membershipCheckoutOrigin: () => "https://egghead.example",
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead.example",
}));
vi.mock("../../src/server/beta-auth-storage", () => ({
  createDeferredLoginOnlyStorage: () => ({}),
}));
vi.mock("../../src/coursebuilder/email-delivery", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendEmail: async (email: { to: string; subject: string; text: string; html: string }) => {
    fixture.events.push("send");
    if (fixture.deliveryFails) throw new Error("no delivery to " + email.to);
    if (fixture.refused) throw new EmailRefusedError(422);
    fixture.sent.push(email);
    return { status: "sent" };
  },
}));
vi.mock("../../src/signup/native-signup-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/signup/native-signup-runtime")>();
  const deps = (): SignupStartPlanDeps => ({
    route: async () => {
      fixture.events.push("route");
      return fixture.route;
    },
    intentStoreReady: async () => true,
    identityHmac: async () => {
      fixture.events.push("hmac");
      return "a".repeat(64);
    },
    hasHeldPayment: async () => {
      if (fixture.held === "unreadable") throw new Error("read failed " + EMAIL);
      return fixture.held;
    },
    classicSells: () => fixture.classicSells,
    reserveSend: async () => {
      fixture.events.push("marker");
      if (fixture.markerFails) throw new SendWindowError();
      return true;
    },
    allowEmail: async () => {
      fixture.events.push("limit");
      return fixture.underLimit;
    },
    emailSent: async () => {
      await save();
      fixture.events.push("marked sent");
    },
    giveBackEmail: async () => {
      await save();
      fixture.events.push("given back");
    },
    firstRequest: async (press) => {
      fixture.events.push("press");
      const first = !fixture.presses.has(press);
      fixture.presses.add(press);
      return first;
    },
    issueCheckoutLink: async (input) => {
      if (fixture.linkFails) throw new Error("no link for " + EMAIL);
      fixture.issue(input);
      fixture.events.push("issue");
      return {
        kind: "issued",
        linkToken: `11111111-2222-4333-8444-555555555555.${"x".repeat(43)}`,
      };
    },
    existingUserId: async () => {
      fixture.events.push("user");
      return fixture.account ? "user-1" : null;
    },
    issueSignInLink: async () => {
      if (fixture.linkFails) throw new Error("no link for " + EMAIL);
      fixture.events.push("signin");
      return "s".repeat(43);
    },
    signInOrigin: async () =>
      (await import("../../src/signup/signin-origin")).runtimeSignInOrigin(),
    now: () => new Date("2026-12-15T12:00:00.000Z"),
  });
  return { ...actual, runtimeSignupStartDeps: deps };
});

vi.mock("../../src/signup/native-signup-checkout-runtime", () => ({
  runtimeSignupCheckoutDeps: () => ({
    settleTeam: async () => "proceed",
    claim: async () => (fixture.link ? { emailNormalized: EMAIL } : null),
    repeat: async () => null,
    restart: fixture.restarted,
    lostOffer: async () => false,
    takeForReissue: async () => null,
    reissue: async () => "refused",
    route: async () => fixture.route,
    open: fixture.opened,
    now: () => new Date(),
  }),
}));

const { continueNativeSignupCheckout } = await import("../../src/app/signup/checkout/actions");

it("sends a guest with a debit balance straight to payment support", async () => {
  fixture.opened.mockResolvedValue({ kind: "refused", reason: "debit-balance" });
  await expect(continueNativeSignupCheckout(buttonForm())).rejects.toThrow(
    "redirect:/checkout/support",
  );
});
const buttonForm = () => {
  const data = new FormData();
  data.set("plan", "annual");
  data.set("priceId", "egghead-pro-annual");
  return data;
};

const LESSON = "/lessons/intro~123";
const PRICING = "/pricing?checkout=individual&plan=annual";
const KEPT = "&returnTo=%2Flessons%2Fintro~123";

it("the button on the emailed page takes the lesson along wherever it sends the buyer", async () => {
  const pressed = async (data = buttonForm()) => {
    data.set("returnTo", LESSON);
    return continueNativeSignupCheckout(data).catch(String);
  };
  fixture.opened.mockResolvedValue({ kind: "refused", reason: "checkout-pending" });
  expect(await pressed()).toBe(`Error: redirect:${PRICING}${KEPT}&error=checkout-pending`);
  fixture.link = false;
  expect(await pressed()).toBe(`Error: redirect:/signup/checkout?expired=1${KEPT}`);
  expect(await continueNativeSignupCheckout(buttonForm()).catch(String)).toBe(
    "Error: redirect:/signup/checkout?expired=1",
  );
  fixture.link = true;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  fixture.opened.mockRejectedValue(new Error("no answer"));
  expect(await pressed()).toBe(`Error: redirect:${PRICING}${KEPT}&error=checkout`);
  expect(errors).toHaveBeenCalledOnce();
  errors.mockRestore();
  const without = buttonForm();
  without.delete("priceId");
  expect(await pressed(without)).toBe(`Error: redirect:${PRICING}${KEPT}&error=invalid-product`);
  // They have an account by now: the new email brings them back to it too.
  fixture.route = { kind: "existing_cb_account" };
  expect(await pressed()).toBe("Error: redirect:/pricing/check-email");
  expect(fixture.restarted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ emailNormalized: EMAIL, plan: "annual", returnTo: LESSON }),
  );
  fixture.ready = false;
  expect(await pressed()).toBe(`Error: redirect:${PRICING}${KEPT}`);
});

const { startNativeSignup } = await import("../../src/app/pricing/actions");

const form = (email = EMAIL) => {
  const data = new FormData();
  data.set("email", email);
  data.set("confirmed", "1");
  data.set("plan", "annual");
  return data;
};
async function submit(data = form()) {
  const error = await startNativeSignup(data).then(
    () => new Error("no redirect"),
    (thrown: unknown) => (thrown instanceof Error ? thrown : new Error("non-error")),
  );
  return error.message;
}
async function drainAfter() {
  const tasks = fixture.after.splice(0);
  await tasks.reduce((previous, task) => previous.then(task), Promise.resolve());
}

/** The address in the one email that went out. */
function mailed() {
  const [mail, ...more] = fixture.sent.splice(0);
  const link = mail && /https:\/\/\S+/.exec(mail.text)?.[0];
  if (!link || more.length) throw new Error("Expected one email with a link");
  return new URL(link).searchParams;
}

it("the email keeps the lesson they came from, whichever link it has", async () => {
  const start = async (...lessons: string[]) => {
    const data = form();
    for (const lesson of lessons) data.append("returnTo", lesson);
    expect(await submit(data)).toBe("redirect:/pricing/check-email");
    await drainAfter();
    return mailed();
  };
  fixture.route = { kind: "cb_new" };
  expect((await start(LESSON)).get("returnTo")).toBe(LESSON);
  // Only a lesson, a course or a playlist, and only one.
  expect((await start("//example.invalid/lessons/a")).has("returnTo")).toBe(false);
  expect((await start(LESSON, LESSON)).has("returnTo")).toBe(false);
  expect((await start()).has("returnTo")).toBe(false);
  fixture.route = { kind: "existing_cb_account" };
  expect((await start(LESSON)).get("next")).toBe(`${PRICING}&resume=1${KEPT}`);
  expect((await start("/profile")).get("next")).toBe(`${PRICING}&resume=1`);
});

it("a start that can't go on keeps the lesson too", async () => {
  const start = (change: (data: FormData) => void) => {
    const data = form();
    data.set("returnTo", LESSON);
    change(data);
    return submit(data);
  };
  expect(await start((data) => data.set("email", "nobody"))).toBe(
    `redirect:${PRICING}${KEPT}&error=invalid-email`,
  );
  expect(await start((data) => data.delete("confirmed"))).toBe(
    `redirect:${PRICING}${KEPT}&error=unconfirmed`,
  );
  // A quote while discounts are off.
  expect(await start((data) => data.set("discountKey", "a"))).toBe(
    `redirect:${PRICING}${KEPT}&error=offer-changed`,
  );
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  expect(await start(() => {})).toBe(
    `redirect:/login?callbackUrl=${encodeURIComponent(PRICING + KEPT)}`,
  );
  fixture.ready = false;
  expect(await start(() => {})).toBe(`redirect:${PRICING}${KEPT}`);
  expect(fixture.after).toEqual([]);
});

beforeEach(() => {
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  fixture.after.length = 0;
  fixture.events.length = 0;
  fixture.sent.length = 0;
  fixture.ready = true;
  fixture.held = false;
  fixture.classicSells = true;
  fixture.account = true;
  fixture.markerFails = false;
  fixture.deliveryFails = false;
  fixture.refused = false;
  fixture.linkFails = false;
  fixture.underLimit = true;
  fixture.presses.clear();
  fixture.issue.mockClear();
  fixture.route = { kind: "cb_new" };
  fixture.link = true;
  fixture.opened.mockReset();
  fixture.restarted.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

const ROUTES: readonly [string, SignupRoute, string | null][] = [
  ["cb_new", { kind: "cb_new" }, "Continue to your egghead membership"],
  ["existing CB account", { kind: "existing_cb_account" }, "Sign in to egghead"],
  // Delivery would refuse it too, so nothing is planned.
  ["suppressed", { kind: "rails", reason: "suppressed" }, null],
  [
    "live Rails subscription",
    { kind: "rails", reason: "live_rails_subscription" },
    "Continue to your egghead membership",
  ],
];

it("every route gets the same response, closed before any identity work or delivery", async () => {
  const responses = await mapInOrder(ROUTES, async ([, route, subject]) => {
    fixture.route = route;
    fixture.events.length = 0;
    fixture.sent.length = 0;
    const response = await submit();
    // The response is out; nothing identity-dependent has run yet.
    expect(fixture.events).toEqual(["after-scheduled", "response"]);
    await drainAfter();
    expect(fixture.events[2]).toBe("route");
    if (subject === null) {
      expect(fixture.events).toHaveLength(3);
      expect(fixture.sent).toEqual([]);
      return response;
    }
    expect(fixture.events.slice(-2)).toEqual(["marked sent", "send"]);
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]?.to).toBe(EMAIL);
    expect(fixture.sent[0]?.subject).toBe(subject);
    return response;
  });
  expect([...new Set(responses)]).toEqual(["redirect:/pricing/check-email"]);
});

it("past the limit the response is the same, and no link is made or sent", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  fixture.underLimit = false;
  await mapInOrder(["cb_new", "existing_cb_account"] as const, async (kind) => {
    fixture.route = { kind };
    fixture.events.length = 0;
    expect(await submit()).toBe("redirect:/pricing/check-email");
    expect(fixture.events).toEqual(["after-scheduled", "response"]);
    await drainAfter();
    expect(fixture.events).toContain("limit");
    for (const event of ["issue", "signin", "send"]) expect(fixture.events).not.toContain(event);
  });
  expect(fixture.sent).toEqual([]);
  expect(errors).not.toHaveBeenCalled();
  errors.mockRestore();
});

it("the same press sent twice by the browser sends one email, and a new press another", async () => {
  await mapInOrder(["cb_new", "existing_cb_account"] as const, async (kind) => {
    fixture.route = { kind };
    fixture.sent.length = 0;
    const press = async (name?: string) => {
      const data = form();
      if (name) data.set("press", name);
      fixture.events.length = 0;
      const response = await submit(data);
      expect(fixture.events).toEqual(["after-scheduled", "response"]);
      await drainAfter();
      return [response, fixture.sent.length];
    };
    const same = "redirect:/pricing/check-email";
    expect(await press(`${kind}-press-one`)).toEqual([same, 1]);
    expect(await press(`${kind}-press-one`)).toEqual([same, 1]);
    // Nothing was made or counted for it.
    expect(fixture.events.slice(2)).toEqual(["route", "press"]);
    expect(await press(`${kind}-press-two`)).toEqual([same, 2]);
    // A page from before the field.
    expect(await press()).toEqual([same, 3]);
    expect(await press()).toEqual([same, 4]);
  });
});

it("an email that certainly didn't go isn't counted, and one that may have gone is", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const failures = [
    {
      fault: "linkFails",
      marked: ["given back"],
      line: "[signup] Native signup start failed alert=signup-start-failed",
    },
    {
      fault: "refused",
      marked: ["marked sent", "given back"],
      line: "[signup] Native signup email failed alert=signup-email-failed",
    },
    // No answer from the mail service: it may be on its way.
    {
      fault: "deliveryFails",
      marked: ["marked sent"],
      line: "[signup] Native signup email failed alert=signup-email-failed",
    },
  ] as const;
  const cases = (["cb_new", "existing_cb_account"] as const).flatMap((kind) =>
    failures.map((failure) => ({ kind, failure })),
  );
  await mapInOrder(cases, async ({ kind, failure: { fault, marked, line } }) => {
    fixture.route = { kind };
    fixture.events.length = 0;
    errors.mockClear();
    fixture[fault] = true;
    expect(await submit()).toBe("redirect:/pricing/check-email");
    await drainAfter();
    fixture[fault] = false;
    const marks = fixture.events.filter((event) => ["given back", "marked sent"].includes(event));
    expect(marks).toEqual(marked);
    expect(errors.mock.calls).toEqual([[line]]);
  });
  expect(fixture.sent).toEqual([]);
  fixture.events.length = 0;
  await submit();
  await drainAfter();
  expect(fixture.sent).toHaveLength(1);
  // Just before the mail service is asked: a server that dies earlier leaves it unmarked.
  expect(fixture.events.slice(-2)).toEqual(["marked sent", "send"]);
  expect(fixture.events).not.toContain("given back");
  errors.mockRestore();
});

it("a held paid buyer gets the same response, and the payment-received note instead of a link", async () => {
  fixture.route = { kind: "rails", reason: "live_rails_subscription" };
  fixture.held = true;
  expect(await submit()).toBe("redirect:/pricing/check-email");
  await drainAfter();
  expect(fixture.sent.map((email) => email.subject)).toEqual(["We received your egghead payment"]);
  for (const email of fixture.sent) expect(email.text).not.toMatch(/https?:/);
});

it("a held-payment read that fails sends nothing, and logs a line that names nobody", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  fixture.held = "unreadable";
  await mapInOrder([true, false], async (classicSells) => {
    fixture.classicSells = classicSells;
    fixture.route = { kind: "rails", reason: "live_rails_subscription" };
    expect(await submit()).toBe("redirect:/pricing/check-email");
    await drainAfter();
  });
  expect(fixture.sent).toEqual([]);
  const line = "[signup] Native signup start failed alert=signup-start-failed";
  expect(logged.mock.calls).toEqual([[line], [line]]);
  logged.mockRestore();
});

const held = (reason: RailsRouteReason): SignupRoute => ({ kind: "rails", reason });
/** Every link in a mail, and the page a sign-in link goes on to. */
function linksIn({ text, html }: { text: string; html: string }) {
  const links = [...`${text} ${html.replaceAll("&amp;", "&")}`.matchAll(/https?:[^\s"<]+/g)].map(
    ([link]) => new URL(link),
  );
  return links.flatMap((link) => {
    const next = link.searchParams.get("next");
    return next ? [link.href, new URL(next, link).href] : [link.href];
  });
}
const noClassicLink = (email: { text: string; html: string }) => {
  const links = linksIn(email);
  expect(links.length).toBeGreaterThanOrEqual(2);
  for (const link of links) expect(new URL(link).searchParams.get("checkout")).not.toBe("classic");
};

it("before the switch, an address a member was moved off gets the short note, not a link to buy", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fixture.route = held("former_address");
  fixture.account = false;
  expect(await submit()).toBe("redirect:/pricing/check-email");
  await drainAfter();
  expect(fixture.sent.map((email) => email.subject)).toEqual([
    "We couldn't open your egghead checkout",
  ]);
  fixture.sent.forEach(noClassicLink);
});

it("once this site is egghead.io, a held address still gets the same response, and never a classic link", async () => {
  fixture.classicSells = false;
  const cases: readonly [SignupRoute, boolean, string | null][] = [
    [held("live_rails_subscription"), true, "Sign in to egghead"],
    [held("live_rails_subscription"), false, "We couldn't open your egghead checkout"],
    [held("index_unavailable"), false, "egghead checkout isn't available right now"],
    [held("suppressed"), true, null],
    [{ kind: "cb_new" }, false, "Continue to your egghead membership"],
  ];
  const responses = await mapInOrder(cases, async ([route, account, subject]) => {
    fixture.route = route;
    fixture.account = account;
    fixture.events.length = 0;
    fixture.sent.length = 0;
    const response = await submit();
    expect(fixture.events).toEqual(["after-scheduled", "response"]);
    await drainAfter();
    expect(fixture.sent.map((email) => email.subject)).toEqual(subject ? [subject] : []);
    fixture.sent.forEach(noClassicLink);
    // Someone with an account goes on to the plan they chose.
    if (subject === "Sign in to egghead")
      expect(fixture.sent.flatMap(linksIn).some((link) => link.includes("plan=annual"))).toBe(true);
    return response;
  });
  expect([...new Set(responses)]).toEqual(["redirect:/pricing/check-email"]);
});

it.each([
  {
    what: "the send limit can't be saved",
    alert: "[signup] Native signup start failed alert=signup-start-failed",
  },
  {
    what: "delivery fails",
    alert: "[signup] Native signup email failed alert=signup-email-failed",
  },
])(
  "when $what, a held address gets the same response, no email and one line that names nobody",
  async ({ what, alert }) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const marker = what !== "delivery fails";
    fixture.markerFails = marker;
    fixture.deliveryFails = !marker;
    fixture.classicSells = false;
    fixture.account = false;
    fixture.route = held("live_rails_subscription");
    expect(await submit()).toBe("redirect:/pricing/check-email");
    expect(fixture.events).toEqual(["after-scheduled", "response"]);
    await drainAfter();
    expect(fixture.events).toContain("marker");
    expect(fixture.events.includes("send")).toBe(!marker);
    expect(fixture.sent).toEqual([]);
    // One try: nothing here sends again by itself.
    expect(logged.mock.calls).toEqual([[alert]]);
    logged.mockRestore();
  },
);

it("the sales switch and the flag stop a start before any identity work", async () => {
  fixture.ready = false;
  expect(await submit()).toBe("redirect:/pricing?checkout=individual&plan=annual");
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  fixture.ready = true;
  expect(await submit()).toMatch(/^redirect:\/login\?callbackUrl=/);
  await drainAfter();
  expect(fixture.events).toEqual(["response", "response"]);
  expect(fixture.sent).toEqual([]);
});

it("stores the validated quote and emails only the public discount selection", async () => {
  const row = {
    selection: "coupon:SAVE",
    interval: "annual",
    coupon: "synthetic-provider-id",
    duration: { kind: "once" },
    amount: { percentOff: 20 },
    expiresAt: null,
  };
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", JSON.stringify([row]));
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  const offer = displayDiscount({ coupon: "SAVE" }, "annual", "US");
  if (!offer || offer === "unavailable") throw new Error("Missing offer");
  const data = form();
  data.set("discountSelection", offer.selection);
  data.set("discountKey", offer.key);
  data.set("quotedCents", String(offer.total));
  fixture.route = { kind: "cb_new" };
  expect(await submit(data)).toBe("redirect:/pricing/check-email");
  await drainAfter();
  expect(fixture.issue).toHaveBeenCalledWith(
    expect.objectContaining({
      quote: { selection: row.selection, key: offer.key, interval: "annual", total: 12000 },
    }),
  );
  const message = fixture.sent[0]?.text ?? "";
  expect(message).toMatch(/\/signup\/checkout\?t=[^&\s]+&plan=annual&coupon=SAVE\n/);
  for (const secret of [EMAIL, offer.key, row.coupon, "SAVE", "12000"])
    expect(message.replace("&coupon=SAVE", "")).not.toContain(secret);
  data.set("quotedCents", "1");
  expect(await submit(data)).toContain("offer-changed");
  data.set("quotedCents", "12000");
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", JSON.stringify([{ ...row, duration: { kind: "forever" } }]));
  expect(await submit(data)).toContain("offer-changed");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", undefined);
  expect(await submit(data)).toContain("offer-changed");
  await drainAfter();
  expect(fixture.issue).toHaveBeenCalledTimes(1);
});
