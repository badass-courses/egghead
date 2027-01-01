import { redirect } from "next/navigation";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  ReviewBehindHash,
  ReviewFor,
  reviewOrRetry,
} from "../../src/app/signup/checkout/review-behind-hash";
import { linkCodeIn, withLinkCode } from "../../src/signup/link-code";

const ask = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/signup/checkout/review-action", () => ({ reviewSignupLink: ask }));
beforeEach(() => {
  ask.mockReset();
});

const HASH = "#t=synthetic.code";
const query = { plan: "annual" };

it("shows what the server answers for the link's code", async () => {
  ask.mockResolvedValue(<p>$150</p>);
  expect(renderToStaticMarkup(<>{await reviewOrRetry(HASH, query)}</>)).toBe("<p>$150</p>");
  expect(ask.mock.calls).toEqual([["synthetic.code", query]]);
});

it("leaves a redirect to Next", async () => {
  ask.mockImplementation(async () => redirect("/pricing", "replace"));
  await expect(reviewOrRetry(HASH, query)).rejects.toMatchObject({
    digest: expect.stringMatching(/^NEXT_REDIRECT;replace;\/pricing;/),
  });
});

it("says that the link still works when the request fails", async () => {
  ask.mockRejectedValue(new TypeError("Failed to fetch synthetic.code"));
  const html = renderToStaticMarkup(<>{await reviewOrRetry(HASH, query)}</>);
  expect(html).toContain("We couldn’t load this page");
  expect(html).toContain("Your link still works.");
  expect(html).toMatch(/<button[^>]* type="button">Try again<\/button>/);
  expect(html).not.toContain("synthetic.code");
});

it("shows an answer only for the link it was for", () => {
  const review = { hash: HASH, shown: <p>$150</p> };
  const shown = (hash: string | null) => renderToStaticMarkup(<ReviewFor {...{ hash, review }} />);
  expect(shown(HASH)).toBe("<p>$150</p>");
  expect(shown("#t=another.code")).not.toContain("$150");
  expect(shown(null)).not.toContain("$150");
});

const waiting = (hash: string | null) =>
  renderToStaticMarkup(<ReviewFor hash={hash} review={null} />);
it("speaks of JavaScript only until the script runs", () => {
  expect(waiting(null)).toContain("turn on JavaScript");
  expect(waiting(HASH)).toContain("Loading checkout details");
  expect(waiting(HASH)).not.toContain("JavaScript");
  // The server never knows what is behind the `#`.
  expect(renderToStaticMarkup(<ReviewBehindHash query={query} />)).toBe(waiting(null));
});

it("gets every code back from its link", () => {
  for (const code of ["A-z_0.9", "a+b&c=d%20e#f/é"]) {
    const { hash, search } = new URL(withLinkCode("https://egghead.io/signup?plan=annual", code));
    expect([linkCodeIn(hash), search]).toEqual([code, "?plan=annual"]);
  }
});
