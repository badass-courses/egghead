import type { ReactElement, ReactNode } from "react";
import { isValidElement } from "react";
import { getPPPDiscountPercent } from "@coursebuilder/commerce/parity-coupon";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Someone signed out in a country with a regional price: they tick or untick the
// box, confirm their email, and the server reads the form they send.

// No browser here, so each component keeps its state in `slots` and a test calls it
// again after an event.
const hooks = vi.hoisted((): { slots: unknown[] | null; at: number } => ({ slots: null, at: 0 }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const { slots } = hooks;
      if (!slots) return actual.useState(initial);
      const at = hooks.at++;
      if (!(at in slots)) slots[at] = typeof initial === "function" ? initial() : initial;
      return [slots[at], (next: unknown) => (slots[at] = next)];
    },
  };
});
vi.mock("../../src/app/pricing/actions", () => ({
  startSubscriptionCheckout: vi.fn(),
  startNativeSignup: vi.fn(),
}));
import { startNativeSignup } from "../../src/app/pricing/actions";
import { NativeSignupForm } from "../../src/app/pricing/native-signup-form";
import { acceptSignupStart } from "../../src/signup/native-signup-defer";
import { SubscriptionOptions } from "../../src/app/pricing/subscription-options";
import { TeamFields } from "../../src/app/pricing/team-review";
import { startSignupQuote } from "../../src/signup/signup-discount";
import { pricesFor } from "../../src/subscriptions/discount-pricing";
import { proSeatCents } from "../../src/subscriptions/public-offer";
import {
  currentTeamQuote,
  reviewTerms,
  submittedTeamReview,
} from "../../src/subscriptions/team-review";

const percentOff = Math.round(getPPPDiscountPercent("IN") * 100);
const total = 150 * (100 - percentOff);
const regionalRow = {
  selection: "ppp",
  interval: "annual",
  coupon: "synthetic_ppp",
  duration: { kind: "forever" },
  expiresAt: null,
  amount: { percentOff },
};
const annual = {
  productId: "egghead-pro",
  priceId: "egghead-pro-annual",
  volume: "annual",
  name: "egghead Pro",
  description: null,
  currency: "usd",
  price: "$150",
  unitAmount: 150,
  billingInterval: "year",
  intervalCount: 1,
  label: "Yearly",
} as const;
const india = new Headers({ "x-vercel-ip-country": "IN" });

beforeEach(() => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", JSON.stringify([regionalRow]));
});
afterEach(() => {
  hooks.slots = null;
  vi.unstubAllEnvs();
});

type Element = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap((child: ReactNode) => elements(child));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node as Element, ...elements(node.props.children)];
}
function mount<Props>(component: (props: Props) => ReactNode) {
  const slots: unknown[] = [];
  return (props: Props) => {
    Object.assign(hooks, { slots, at: 0 });
    const found = elements(component(props));
    hooks.slots = null;
    return (match: (element: Element) => boolean) => {
      const element = found.find(match);
      if (!element || found.filter(match).length > 1) throw new Error("Expected one element");
      return { ...element, all: found };
    };
  };
}
function call(handler: unknown, event: object) {
  if (typeof handler !== "function") throw new Error("Expected a handler");
  Reflect.apply(handler, undefined, [event]);
}
const isSignupForm = (
  element: ReactElement,
): element is ReactElement<Parameters<typeof NativeSignupForm>[0]> =>
  element.type === NativeSignupForm;

/** The signed-out page and the form inside it, as the buyer has them. */
function visit(picked: boolean) {
  const page = mount(SubscriptionOptions);
  const signup = mount(NativeSignupForm);
  const look = () =>
    page({
      checkoutAvailable: true,
      configured: true,
      defaultPriceId: "egghead-pro-annual",
      individual: true,
      nativeSignup: true,
      signedIn: false,
      regionalPicked: picked,
      options: [
        {
          ...annual,
          ...pricesFor(picked ? { ppp: "1" } : {}, "annual", "IN"),
        },
      ],
    });
  const form = () => {
    const element: ReactElement = look()(isSignupForm);
    if (!isSignupForm(element)) throw new Error("Expected the signup form");
    return signup(element.props);
  };
  return {
    tick(checked: boolean) {
      call(look()(({ props }) => props["name"] === "regionalPrice").props["onChange"], {
        currentTarget: { checked },
      });
    },
    signInLink: () => form()(({ props }) => typeof props["href"] === "string").props["href"],
    confirmEmail() {
      call(form()(({ props }) => props["id"] === "native-signup-email").props["onChange"], {
        currentTarget: { value: "buyer@example.invalid" },
      });
      call(form()(({ type }) => type === "form").props["onSubmit"], {
        preventDefault: () => {},
        currentTarget: { reportValidity: () => true },
      });
    },
    changeEmail() {
      call(
        form()(({ props }) => props["children"] === "Use a different email").props["onClick"],
        {},
      );
    },
    /** The name this confirmation goes under. */
    press: () => form()(({ props }) => props["name"] === "press").props["value"],
    /** What the server makes of the form as it is now. */
    send() {
      const sent = form()(({ type }) => type === "form");
      expect(sent.props["action"]).toBe(startNativeSignup);
      const data = new FormData();
      for (const { type, props } of sent.all)
        if (type === "input") data.append(String(props["name"]), String(props["value"]));
      expect(data.get("email")).toBe("buyer@example.invalid");
      return startSignupQuote(data, "annual", india);
    },
  };
}
const regional = expect.objectContaining({ selection: "ppp", interval: "annual", total });
const signIn = (more = "") =>
  "/login?callbackUrl=" + encodeURIComponent("/pricing?checkout=individual&plan=annual" + more);

it("sends the regional price they picked, and the server accepts it", () => {
  const buyer = visit(true);
  buyer.confirmEmail();
  expect(buyer.send()).toEqual(regional);
});

it("names each confirmation once, so a request sent again is known", () => {
  const buyer = visit(false);
  buyer.confirmEmail();
  const first = buyer.press();
  expect(buyer.press()).toBe(first);
  const data = new FormData();
  for (const [name, value] of [
    ["email", "buyer@example.invalid"],
    ["confirmed", "1"],
    ["press", String(first)],
  ] as const)
    data.set(name, value);
  expect(acceptSignupStart(data)).toMatchObject({ press: first });
  buyer.changeEmail();
  buyer.confirmEmail();
  expect(buyer.press()).not.toBe(first);
});

it("the team form sends only what the server takes for a team", () => {
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", "price_annual");
  const quote = currentTeamQuote({ interval: "annual", quantity: 5 }, "US");
  if (!quote) throw new Error("Expected a quote");
  const signup = mount(NativeSignupForm);
  const form = () => signup({ plan: undefined, team: reviewTerms(quote) });
  call(form()(({ props }) => props["id"] === "native-signup-email").props["onChange"], {
    currentTarget: { value: "buyer@example.invalid" },
  });
  call(form()(({ type }) => type === "form").props["onSubmit"], {
    preventDefault: () => {},
    currentTarget: { reportValidity: () => true },
  });
  const { all } = form()(({ type }) => type === "form");
  const data = new FormData();
  for (const { type, props } of [...all, ...elements(TeamFields({ review: reviewTerms(quote) }))])
    if (type === "input") data.append(String(props["name"]), String(props["value"]));
  expect(all.some(({ type }) => type === TeamFields)).toBe(true);
  expect(data.get("press")).toMatch(/^\d+-/);
  expect(submittedTeamReview(data, "US", "email")).toEqual({
    selection: { interval: "annual", quantity: 5 },
    quote,
  });
  // Only that form names its press.
  expect(submittedTeamReview(data, "US", "signed")).toBeNull();
});

it("follows the box, also once the email is being confirmed", () => {
  const buyer = visit(false);
  buyer.confirmEmail();
  expect(buyer.send()).toBeNull();
  buyer.tick(true);
  expect(buyer.send()).toEqual(regional);
  buyer.tick(false);
  expect(buyer.send()).toBeNull();
});

it("switches the email form between a one-time sale and the regional price", () => {
  const sale = {
    ...regionalRow,
    selection: "sale",
    coupon: "synthetic_sale",
    duration: { kind: "once" },
    amount: { percentOff: percentOff + 1 },
  };
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", JSON.stringify([regionalRow, sale]));
  const onSale = expect.objectContaining({ selection: "sale", total: total - 150 });
  const buyer = visit(false);
  buyer.confirmEmail();
  expect(buyer.send()).toEqual(onSale);
  buyer.tick(true);
  expect(buyer.send()).toEqual(regional);
  buyer.tick(false);
  expect(buyer.send()).toEqual(onSale);
});

it("keeps the pick in the form's sign-in link", () => {
  const buyer = visit(true);
  expect(buyer.signInLink()).toBe(signIn("&ppp=1"));
  buyer.tick(false);
  expect(buyer.signInLink()).toBe(signIn());
  buyer.tick(true);
  expect(buyer.signInLink()).toBe(signIn("&ppp=1"));
});

// The pricing page has no seats field beside a discount today. If it ever does, one
// person's total must not stand for a team.
it.each([
  ["a regional link and a sale at the same price", { ppp: "1" }, "ppp", "forever", false],
  ["an ordinary sale", {}, "sale", "forever", false],
  ["the regional box ticked beside a one-time sale", { ppp: "1" }, "ppp", "once", true],
])("shows two seats at the team price with %s", (_, query, selection, kind, box) => {
  const sale = {
    ...regionalRow,
    selection: "sale",
    coupon: "synthetic_sale",
    duration: { kind },
  };
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", JSON.stringify([regionalRow, sale]));
  const prices = pricesFor(query, "annual", "IN");
  const page = mount(SubscriptionOptions);
  const look = () =>
    page({
      checkoutAvailable: true,
      configured: true,
      defaultPriceId: annual.priceId,
      signedIn: true,
      regionalPicked: selection === "ppp",
      options: [{ ...annual, ...prices }],
    });
  const hasBox = () =>
    look()(({ type }) => type === "form").all.some(
      ({ props }) => props["name"] === "regionalPrice",
    );
  const sent = () => {
    const { all } = look()(({ type }) => type === "form");
    return Object.fromEntries(
      all
        .filter(({ type, props }) => type === "input" && props["type"] === "hidden")
        .map(({ props }) => [props["name"], props["value"]]),
    );
  };
  expect(sent()).toMatchObject({ quantity: 1, quotedCents: total, discountSelection: selection });
  expect(hasBox()).toBe(box);
  call(look()(({ props }) => props["id"] === "subscription-seats").props["onChange"], {
    currentTarget: { valueAsNumber: 2 },
  });
  const team = sent();
  expect(team).toMatchObject({ quantity: 2, quotedCents: proSeatCents("annual", 2) * 2 });
  expect(team).not.toHaveProperty("discountSelection");
  expect(team).not.toHaveProperty("discountKey");
  expect(hasBox()).toBe(false);
});
