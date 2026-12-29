const discountRows = vi.hoisted((): { current: readonly unknown[] } => ({ current: [] }));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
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
  discountRows.current = [regionalRow];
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
const isTeamFields = (
  element: ReactElement,
): element is ReactElement<Parameters<typeof TeamFields>[0]> => element.type === TeamFields;
/** What the browser sends for a form: only the fields inside it that aren't disabled. */
function fields(form: Element): FormData {
  const data = new FormData();
  const inside = elements(form).flatMap((element) =>
    isTeamFields(element) ? elements(TeamFields(element.props)) : [element],
  );
  for (const { type, props } of inside)
    if (type === "input" && !props["disabled"])
      data.append(String(props["name"]), String(props["value"]));
  return data;
}
/** One press of its button: what reaches the server. */
function press(form: Element): FormData {
  const sent = vi.mocked(startNativeSignup).mockClear();
  call(form.props["action"], fields(form));
  expect(sent).toHaveBeenCalledOnce();
  const [data] = sent.mock.calls[0] ?? [];
  if (!data) throw new Error("Expected a form");
  return data;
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
          ...pricesFor(picked ? { ppp: "1" } : {}, "annual", "IN", discountRows.current),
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
    press: () => press(form()(({ type }) => type === "form")),
    /** What the server makes of the form as it is now. */
    send() {
      const data = this.press();
      expect(data.get("email")).toBe("buyer@example.invalid");
      return startSignupQuote(data, "annual", india);
    },
  };
}
const regional = expect.objectContaining({ selection: "ppp", interval: "annual", total });
const signIn = (more = "") =>
  "/login?callbackUrl=" + encodeURIComponent("/pricing?checkout=individual&plan=annual" + more);

it("sends the regional price they picked, and the server accepts it", async () => {
  const buyer = visit(true);
  buyer.confirmEmail();
  expect(await buyer.send()).toEqual(regional);
});

it("names each press of the button, so pressing it again counts", () => {
  const buyer = visit(false);
  buyer.confirmEmail();
  // The second one on the same page, as after coming back to it.
  const name = () => {
    const accepted = acceptSignupStart(buyer.press());
    if (!accepted.ok || !accepted.press) throw new Error("Expected a named press");
    return accepted.press;
  };
  const names = [name(), name()];
  buyer.changeEmail();
  buyer.confirmEmail();
  expect(new Set([...names, name()]).size).toBe(3);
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
  const data = press(form()(({ type }) => type === "form"));
  expect(data.get("press")).toMatch(/^\d+-/);
  expect(submittedTeamReview(data, "US", "email")).toEqual({
    selection: { interval: "annual", quantity: 5 },
    quote,
  });
  // Only that form names its press.
  expect(submittedTeamReview(data, "US", "signed")).toBeNull();
});

it("sends the lesson they came from with the email, and nothing without one", () => {
  const sent = (returnTo?: string) => {
    const signup = mount(NativeSignupForm);
    const form = () => signup({ plan: "annual", ...(returnTo ? { returnTo } : {}) });
    call(form()(({ props }) => props["id"] === "native-signup-email").props["onChange"], {
      currentTarget: { value: "buyer@example.invalid" },
    });
    call(form()(({ type }) => type === "form").props["onSubmit"], {
      preventDefault: () => {},
      currentTarget: { reportValidity: () => true },
    });
    return press(form()(({ type }) => type === "form")).getAll("returnTo");
  };
  expect(sent("/lessons/intro~123")).toEqual(["/lessons/intro~123"]);
  expect(sent()).toEqual([]);
});

it("follows the box, also once the email is being confirmed", async () => {
  const buyer = visit(false);
  buyer.confirmEmail();
  expect(await buyer.send()).toBeNull();
  buyer.tick(true);
  expect(await buyer.send()).toEqual(regional);
  buyer.tick(false);
  expect(await buyer.send()).toBeNull();
});

it("switches the email form between a one-time sale and the regional price", async () => {
  const sale = {
    ...regionalRow,
    selection: "sale",
    coupon: "synthetic_sale",
    duration: { kind: "once" },
    amount: { percentOff: percentOff + 1 },
  };
  discountRows.current = [regionalRow, sale];
  const onSale = expect.objectContaining({ selection: "sale", total: total - 150 });
  const buyer = visit(false);
  buyer.confirmEmail();
  expect(await buyer.send()).toEqual(onSale);
  buyer.tick(true);
  expect(await buyer.send()).toEqual(regional);
  buyer.tick(false);
  expect(await buyer.send()).toEqual(onSale);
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
  discountRows.current = [regionalRow, sale];
  const prices = pricesFor(query, "annual", "IN", discountRows.current);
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
