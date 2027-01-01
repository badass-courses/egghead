import { redirect } from "next/navigation";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { hashToUse } from "../../src/app/link-hash";
import { LinkFrom } from "../../src/app/signin/link/link-behind-hash";
import { SiteFooter } from "../../src/app/site-footer";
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

it("says that the link isn't used up when the request fails", async () => {
  ask.mockRejectedValue(new TypeError("Failed to fetch synthetic.code"));
  const html = renderToStaticMarkup(<>{await reviewOrRetry(HASH, query)}</>);
  expect(html).toContain("We couldn’t load this page");
  expect(html).toContain("Opening this page didn’t use up your link.");
  expect(html).toMatch(/<button[^>]* type="button">Try again<\/button>/);
  expect(html).not.toContain("synthetic.code");
});

it("shows an answer only for the link it was for", () => {
  const review = { hash: HASH, shown: <p>$150</p> };
  const shown = (hash: string | null) =>
    renderToStaticMarkup(<ReviewFor {...{ hash, review }} late={HASH} />);
  expect(shown(HASH)).toBe("<p>$150</p>");
  expect(shown("#t=another.code")).not.toContain("$150");
  expect(shown(null)).not.toContain("$150");
});

const waiting = (hash: string | null) =>
  renderToStaticMarkup(<ReviewFor hash={hash} late={null} review={null} />);
it("speaks of JavaScript only until the script runs", () => {
  expect(waiting(null)).toContain("turn on JavaScript");
  expect(waiting(HASH)).toContain("Loading checkout details");
  expect(waiting(HASH)).not.toContain("JavaScript");
  // The server never knows what is behind the `#`.
  expect(renderToStaticMarkup(<ReviewBehindHash query={query} />)).toBe(waiting(null));
});

it("offers to ask again when the answer takes long, and keeps waiting", () => {
  const shown = (late: string | null) =>
    renderToStaticMarkup(<ReviewFor hash={HASH} late={late} review={null} />);
  expect(shown(HASH)).toContain("Loading checkout details");
  expect(shown(HASH)).toMatch(/<button[^>]* type="button">Try again<\/button>/);
  for (const other of [null, "#t=another.code"]) expect(shown(other)).not.toContain("Try again");
});

it("keeps a link's code when a link on the page changes the address", () => {
  // Every page has the footer, and its links are the only ones to a place on the same page.
  const footer = renderToStaticMarkup(<SiteFooter />).match(/(?<=href=")#[^"]*/g);
  expect(footer).toEqual(["#top"]);
  for (const code of [HASH, "#a=sealed.address"])
    for (const now of ["#top", "", "#"]) expect(hashToUse(code, now)).toBe(code);
  // The server and the first render in the browser know nothing yet.
  expect([null, "", "#top", HASH].map((now) => hashToUse(null, now))).toEqual([
    null,
    "",
    "#top",
    HASH,
  ]);
});

const button = (hash: string | null) =>
  renderToStaticMarkup(<LinkFrom hash={hash} next="/" oldAccounts over={<p>expired</p>} />);
it("never shows one link's button for another link, even a damaged one", () => {
  const code = "A".repeat(43);
  const damaged = ["#t=", "#t", "#a", "#a=", "#a=not%20one", `#t=${code.slice(1)}`];
  // With its `=` encoded or lost, in capitals, or with a second `#`.
  const other = "B".repeat(43);
  damaged.push(`#t%3D${other}`, `#t${other}`, `#T=${other}`, `##t=${other}`, "#T", "#top=", "#Top");
  for (const before of [`#t=${code}`, "#a=sealed.address"]) {
    expect(button(hashToUse(before, "#top"))).toContain("<button");
    for (const now of damaged) expect(button(hashToUse(before, now))).toBe("<p>expired</p>");
  }
  for (const now of ["#t=another.code", "#a=another.address"]) {
    expect(hashToUse(HASH, now)).toBe(now);
    expect(hashToUse("#a=sealed.address", now)).toBe(now);
  }
});

it("gets every code back from its link", () => {
  for (const code of ["A-z_0.9", "a+b&c=d%20e#f/é"]) {
    const { hash, search } = new URL(withLinkCode("https://egghead.io/signup?plan=annual", code));
    expect([linkCodeIn(hash), search]).toEqual([code, "?plan=annual"]);
  }
});
