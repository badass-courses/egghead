import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SignupThanksPage from "../../src/app/signup/thanks/page";
import { checkoutSupportReference } from "../../src/subscriptions/alerts";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

async function page(query: Record<string, string>) {
  const stream = await renderToReadableStream(
    await SignupThanksPage({ searchParams: Promise.resolve(query) }),
  );
  await stream.allReady;
  return new Response(stream).text();
}

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

it("keeps the pilot's payment-without-access wording and never promises a sign-in email (Sol r2 pay p8)", async () => {
  const sessionId = "cs_live_a1B2c3";
  const html = await page({ session_id: sessionId });
  const reference = checkoutSupportReference(sessionId);
  expect(html).toContain("Thanks for subscribing.");
  expect(html).toContain("We’re activating your membership.");
  expect(html).toContain("You don’t need to pay again.");
  expect(html).toContain(`<code>${reference}</code>`);
  expect(html).toContain(`mailto:support@egghead.io?subject=Membership%20access%20${reference}`);
  expect(html).not.toContain(sessionId);
  expect(html).not.toMatch(/sign-in link|we.ll email you|check your email/i);
});

it("an unusable session id gets the same page without a reference", async () => {
  await mapInOrder(["", "x", "cs_live_<script>"], async (sessionId) => {
    const html = await page({ session_id: sessionId });
    expect(html).toContain("You don’t need to pay again.");
    expect(html).not.toContain("<code>");
    expect(html).toContain('href="mailto:support@egghead.io"');
  });
});
