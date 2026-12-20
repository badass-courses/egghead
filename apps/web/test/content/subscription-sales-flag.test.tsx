import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/app/pricing/actions", () => ({
  startSubscriptionCheckout: vi.fn(),
  startNativeSignup: vi.fn(),
}));
import { SubscriptionOptions } from "../../src/app/pricing/subscription-options";

afterEach(() => vi.unstubAllGlobals());
it.each([
  { enabled: true, signedIn: false },
  { enabled: true, signedIn: true },
  { enabled: false, signedIn: false },
  { enabled: false, signedIn: true },
])(
  "plans and the correct purchase path for enabled=$enabled signedIn=$signedIn",
  async ({ enabled, signedIn }) => {
    vi.stubGlobal("React", React);
    const stream = await renderToReadableStream(
      <SubscriptionOptions
        checkoutAvailable={enabled}
        configured
        defaultPriceId="monthly"
        signedIn={signedIn}
        options={[
          {
            productId: "membership",
            priceId: "monthly",
            name: "Membership",
            description: null,
            currency: "usd",
            price: "$20",
            unitAmount: 20,
            billingInterval: "month",
            intervalCount: 1,
            label: "Monthly",
          },
          {
            productId: "membership",
            priceId: "annual",
            name: "Membership",
            description: null,
            currency: "usd",
            price: "$200",
            unitAmount: 200,
            billingInterval: "year",
            intervalCount: 1,
            label: "Annual",
          },
        ]}
      />,
    );
    const html = await new Response(stream).text();
    expect(html).toContain("Monthly");
    expect(html).toContain("Annual");
    expect(html).toContain("Seats");
    expect(html.includes("New memberships are closed")).toBe(!enabled);
    expect(html.includes("<form")).toBe(enabled && signedIn);
    expect(html.includes("Sign in to subscribe")).toBe(enabled && !signedIn);
    if (enabled && !signedIn)
      expect(html).toContain('href="/login?callbackUrl=%2Fpricing%3Fcheckout%3Dindividual"');
    if (enabled && signedIn) {
      expect(html).toContain('name="priceId" value="monthly"');
      expect(html).toContain('name="quantity" value="1"');
    }
  },
);

it.each([true, false])(
  "PR 172 M4: the native form replaces the free-account copy (nativeSignup=%s)",
  async (nativeSignup) => {
    vi.stubGlobal("React", React);
    const stream = await renderToReadableStream(
      <SubscriptionOptions
        checkoutAvailable
        configured
        defaultPriceId="monthly"
        individual
        nativeSignup={nativeSignup}
        signedIn={false}
        options={[
          {
            productId: "membership",
            priceId: "monthly",
            name: "Membership",
            description: null,
            currency: "usd",
            price: "$20",
            unitAmount: 20,
            billingInterval: "month",
            intervalCount: 1,
            label: "Monthly",
          },
        ]}
      />,
    );
    const html = await new Response(stream).text();
    // Flag off keeps main's copy; flag on shows the start form without it.
    expect(html.includes("For existing free accounts.")).toBe(!nativeSignup);
    expect(html.includes("Sign in to subscribe")).toBe(!nativeSignup);
  },
);
