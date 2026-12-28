import { expect, vi } from "vitest";
import { checkoutSupportReference } from "../../src/subscriptions/alerts";
import type { CheckoutHoldCause } from "../../src/subscriptions/checkout-refusal-log";

/** The billing check holds this paid order, and one line says why. */
export async function expectHeld(
  deliver: () => Promise<unknown>,
  sessionId: string,
  cause: CheckoutHoldCause,
) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(deliver()).rejects.toMatchObject({
      code: "checkout-billing-overlap",
      message: "Checkout needs billing review",
    });
    const detail = { sessionSuffix: checkoutSupportReference(sessionId), cause };
    expect(
      warn.mock.calls.flat().filter((line) => String(line).includes("warning=checkout-held")),
    ).toEqual([`[egghead-subscriptions] warning=checkout-held ${JSON.stringify(detail)}`]);
  } finally {
    warn.mockRestore();
  }
}
