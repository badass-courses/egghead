import * as React from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as transfer from "../../src/app/account-ownership-transfer/page";
import * as confirmation from "../../src/app/confirm/forever/page";
import * as gift from "../../src/app/gifts/claim/page";
import * as invoices from "../../src/app/invoices/page";
import * as lifetime from "../../src/app/pricing/forever/page";

const currentUser = vi.hoisted(() => vi.fn());
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: currentUser }));

beforeEach(() => {
  vi.stubGlobal("React", React);
  currentUser.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

async function renderBilling() {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(invoices.default(), {
    onError: (error) => void errors.push(error),
  });
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(errors).toEqual([]);
  expect(html).toContain('href="mailto:support@egghead.io"');
  expect(html).toContain("Has your membership ended");
  expect(html).toContain("another one-time");
  expect(html).not.toContain("<form");
  return html;
}

it("returns signed-out visitors to the invoice index after login", async () => {
  currentUser.mockResolvedValue(null);
  const html = await renderBilling();
  expect(html).toContain('href="/login?callbackUrl=%2Finvoices"');
  expect(html).not.toContain('href="/profile"');
});

it("directs any signed-in user to the existing owner check without displaying identity", async () => {
  currentUser.mockResolvedValue({ id: "synthetic-identity", name: "synthetic-name" });
  const html = await renderBilling();
  expect(html).toContain('href="/profile"');
  expect(html).toContain("Manage Membership");
  expect(html).toContain("Stripe");
  expect(html).not.toMatch(/synthetic-|href="\/login|https:\/\/billing/);
  currentUser.mockResolvedValue({ id: "other-user", role: "admin" });
  expect(await renderBilling()).toEqual(html);
});

it("keeps recovery pages private from crawlers and referrers", () => {
  for (const page of [invoices, transfer, gift, lifetime, confirmation]) {
    expect(page.metadata.robots).toEqual({ index: false, follow: false });
    expect(page.metadata.referrer).toBe("no-referrer");
  }
});

it("offers assisted redemption, verified transfers and lifetime access help without account reads", () => {
  const giftHtml = renderToStaticMarkup(gift.default());
  expect(giftHtml).toContain("gift link");
  const transferHtml = renderToStaticMarkup(transfer.default());
  expect(transferHtml).toContain('href="/team"');
  expect(transferHtml).toContain('href="/login?callbackUrl=%2Fteam"');
  expect(transferHtml).toContain("verify ownership");
  const lifetimeHtml = renderToStaticMarkup(lifetime.default());
  expect(lifetimeHtml).toEqual(renderToStaticMarkup(confirmation.default()));
  expect(lifetimeHtml).toContain("no longer for sale");
  for (const html of [giftHtml, lifetimeHtml]) {
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/profile"');
  }
  for (const html of [giftHtml, transferHtml, lifetimeHtml]) {
    expect(html).toContain('href="mailto:support@egghead.io"');
    expect(html).not.toMatch(/<form|href="[^"]*checkout/);
  }
  expect(currentUser).not.toHaveBeenCalled();
});
