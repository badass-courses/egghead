// Help with a payment comes after the button: before it, a new buyer reads it as trouble.
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SubscriptionOptions } from "../../src/app/pricing/subscription-options";

vi.mock("server-only", () => ({}));
vi.mock("../../src/app/pricing/actions", () => ({
  startNativeSignup: "/signup",
  startSubscriptionCheckout: "/checkout",
}));

type Props = ComponentProps<typeof SubscriptionOptions>;
const plan = { productId: "pro", name: "Pro", description: null, currency: "usd" };
const options: Props["options"] = [
  {
    ...plan,
    priceId: "year",
    volume: "annual",
    label: "Yearly",
    intervalCount: 1,
    billingInterval: "year",
    price: "$150",
    unitAmount: 150,
  },
  {
    ...plan,
    priceId: "month",
    volume: "monthly",
    label: "Monthly",
    intervalCount: 1,
    billingInterval: "month",
    price: "$25",
    unitAmount: 25,
  },
];
const card = (props: Partial<Props>) =>
  renderToStaticMarkup(
    <SubscriptionOptions
      checkoutAvailable
      configured
      defaultPriceId="year"
      individual
      options={options}
      signedIn={false}
      {...props}
    />,
  );
const HELP = 'href="/checkout/support"';

describe("the payment help link on the pricing card", () => {
  it.each([
    ["a new buyer", { nativeSignup: true }, "Continue</button>"],
    ["a member who is signed in", { signedIn: true }, "Subscribe yearly</button>"],
    ["somebody who has to sign in first", {}, "Sign in to subscribe</a>"],
    ["closed sales", { checkoutAvailable: false }, "New memberships are closed."],
  ] satisfies [string, Partial<Props>, string][])(
    "stands below what comes first for %s",
    (_, props, first) => {
      const html = card(props);
      expect(html).toContain(first);
      expect(html.split(HELP)).toHaveLength(2);
      expect(html.indexOf(HELP)).toBeGreaterThan(html.indexOf(first));
      expect(html.indexOf(HELP)).toBeLessThan(html.indexOf("Every membership includes"));
    },
  );

  it("isn't there where the older pricing page takes the question", () => {
    const html = card({ allowClassic: true, nativeSignup: true });
    expect(html).not.toContain(HELP);
    expect(html).toContain("Continue on egghead.io.");
  });

  it("keeps the picked interval", () => {
    const html = card({ nativeSignup: true });
    expect(html.match(/<input[^>]*checked=""[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="year"/);
  });
});
