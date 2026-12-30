import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  links: new Array<{ href: string; label: string; prefetch: unknown }>(),
  menuOpen: false,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  // The menu's state is the only one that starts as false.
  useState: (initial: unknown) => [initial === false ? seen.menuOpen : initial, vi.fn()],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: (props: {
    href: string;
    prefetch?: unknown;
    children: React.ReactNode;
    "aria-current"?: "page";
  }) => {
    const text = React.Children.toArray(props.children).filter(
      (child) => typeof child === "string",
    );
    seen.links.push({ href: props.href, label: text.join(""), prefetch: props.prefetch });
    return (
      <a aria-current={props["aria-current"]} href={props.href}>
        {props.children}
      </a>
    );
  },
}));

import { SiteFooter } from "../../src/app/site-footer";
import { SiteNavView } from "../../src/app/site-nav";

const pricing = { href: "/pricing", label: "Pricing", prefetch: false };
const found = () => seen.links.filter((link) => link.href.startsWith("/pricing"));
const person = (hasProSubscription: boolean) => ({ displayName: "Synthetic", hasProSubscription });

beforeEach(() => {
  seen.links.length = 0;
  seen.menuOpen = false;
  vi.stubGlobal("React", React);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const visitors = [
  ["signed out", { accountState: "anonymous" }, true],
  ["signed in without access", { accountState: "authenticated", account: person(false) }, true],
  ["a member", { accountState: "authenticated", account: person(true) }, false],
  ["not known yet", { accountState: "unknown" }, false],
  ["free mode, signed out", { accountState: "anonymous", freeMode: true }, false],
  [
    "free mode, without access",
    { accountState: "authenticated", account: person(false), freeMode: true },
    false,
  ],
] as const;

it.each(visitors)("the header leads to the prices: %s", (_who, props, shown) => {
  renderToStaticMarkup(<SiteNavView {...props} pathname="/" />);
  expect(found()).toEqual(shown ? [pricing] : []);
  // Beside "Workshops", in the header and again in the open menu.
  seen.links.length = 0;
  seen.menuOpen = true;
  renderToStaticMarkup(<SiteNavView {...props} pathname="/" />);
  const labels = seen.links.map((link) => link.label);
  const row = shown ? ["Workshops", "Pricing"] : ["Workshops"];
  expect(labels.filter((label) => ["Workshops", "Pricing"].includes(label))).toEqual([
    ...row,
    ...row,
  ]);
  expect(found()).toEqual(shown ? [pricing, pricing] : []);
});

it("the header marks the page of the prices as the one you are on", () => {
  const html = renderToStaticMarkup(<SiteNavView accountState="anonymous" pathname="/pricing" />);
  expect(html.match(/<a aria-current="page"[^>]*>/g)).toEqual([
    '<a aria-current="page" href="/pricing">',
  ]);
});

it.each([
  [undefined, true],
  ["0", true],
  ["1", false],
])("the footer leads to the prices, except in free mode: %s", (freeMode, shown) => {
  vi.stubEnv("EGGHEAD_FREE_MODE", freeMode);
  const html = renderToStaticMarkup(<SiteFooter />);
  expect(found()).toEqual(shown ? [pricing] : []);
  const learn = html.match(/<nav aria-label="Learn".*?<\/nav>/s)?.[0];
  expect(learn?.includes(">Pricing<")).toBe(shown);
  expect(learn).toContain(">Articles<");
});

it("no link in the footer loads its page before a click, and those in the header still do", () => {
  renderToStaticMarkup(<SiteFooter />);
  expect(seen.links.length).toBeGreaterThan(10);
  expect(seen.links.filter(({ prefetch }) => prefetch !== false)).toEqual([]);
  seen.links.length = 0;
  renderToStaticMarkup(<SiteNavView accountState="anonymous" pathname="/" />);
  const early = seen.links.filter(({ prefetch }) => prefetch !== false);
  expect(early.map(({ href }) => href)).toEqual(["/", "/workshops", "/q"]);
});
