import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** Rendering to text keeps no state and runs no effects. This keeps both between
 * two renders of the same page, in the order the components ask for them. */
const hooks = vi.hoisted(() => {
  type Effect = {
    deps: readonly unknown[] | undefined;
    run: () => (() => void) | undefined;
    stop?: (() => void) | undefined;
  };
  const kept = { slots: new Array<unknown>(), effects: new Array<Effect>() };
  const turn = { slot: 0, effect: 0, due: new Array<Effect>() };
  const slot = (first: unknown) => {
    const at = turn.slot++;
    if (at === kept.slots.length)
      kept.slots.push(typeof first === "function" ? Reflect.apply(first, null, []) : first);
    return at;
  };
  return {
    kept,
    turn,
    useState: (first: unknown) => {
      const at = slot(first);
      const set = (next: unknown) => {
        kept.slots[at] =
          typeof next === "function" ? Reflect.apply(next, null, [kept.slots[at]]) : next;
      };
      return [kept.slots[at], set];
    },
    useRef: (first: unknown) => kept.slots[slot({ current: first })],
    useEffect: (run: Effect["run"], deps?: readonly unknown[]) => {
      const at = turn.effect++;
      const before = kept.effects[at];
      if (before && deps && before.deps?.every((dep, i) => Object.is(dep, deps[i]))) return;
      const effect: Effect = { deps, run };
      before?.stop?.();
      kept.effects[at] = effect;
      turn.due.push(effect);
    },
  };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: hooks.useEffect,
  useRef: hooks.useRef,
  useState: hooks.useState,
}));
const page = vi.hoisted(() => ({ pathname: "/", router: { push: vi.fn(), refresh: vi.fn() } }));
vi.mock("next/navigation", () => ({
  usePathname: () => page.pathname,
  useRouter: () => page.router,
}));
vi.mock("next/form", () => ({ default: () => null }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

import { SiteNavWithAccount } from "../../src/app/site-nav-with-account";

const MINUTE = 60_000;
const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const member = () => Response.json({ displayName: "Synthetic", hasProSubscription: true });
const nobody = () => Response.json({ displayName: null, hasProSubscription: false });
const failures: [string, () => Promise<Response>][] = [
  ["a 500", async () => new Response("Internal Server Error", { status: 500 })],
  // A body that would read as an account, had the status been good.
  [
    "a 500 with a body",
    async () => Response.json({ displayName: null, hasProSubscription: false }, { status: 500 }),
  ],
  ["no network", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a body that isn't JSON", async () => new Response("<html></html>")],
  ["JSON of another shape", async () => Response.json({ message: "Not an account" })],
];

function header() {
  hooks.turn.slot = 0;
  hooks.turn.effect = 0;
  const html = renderToStaticMarkup(<SiteNavWithAccount />);
  for (const effect of hooks.turn.due.splice(0)) effect.stop = effect.run();
  return {
    account: /<a href="\/profile">(.*?)<\/a>/
      .exec(html)?.[1]
      ?.replaceAll(/<[^>]+>/g, " ")
      .trim(),
    pricing: html.includes('href="/pricing"'),
  };
}

/** The header once the check it started has been answered. */
async function settled(answer: () => Promise<Response> | Response) {
  const asked = request.mock.calls.length;
  request.mockImplementationOnce(async () => answer());
  header();
  if (request.mock.calls.length === asked) window.dispatchEvent(new Event("focus"));
  expect(request.mock.calls.length).toBe(asked + 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return header();
}
const later = () => vi.setSystemTime(Date.now() + MINUTE);

const MEMBER = { account: expect.stringMatching(/^Synthetic\s+Pro$/), pricing: false };
const UNKNOWN = { account: "Account", pricing: false };
const SIGNED_OUT = { account: "Sign in", pricing: true };
const FAILED_FIRST = { account: "Sign in", pricing: false };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hooks.kept.slots.length = 0;
  hooks.kept.effects.length = 0;
  hooks.turn.due.length = 0;
  page.pathname = "/";
  page.router.refresh.mockReset();
  request.mockReset().mockRejectedValue(new Error("Not expected"));
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("claims nothing before the first answer", () => {
  request.mockReturnValue(new Promise(() => {}));
  expect(header()).toEqual(UNKNOWN);
  // Not when it is drawn again either, with the check still open.
  expect(header()).toEqual(UNKNOWN);
  expect(request).toHaveBeenCalledOnce();
});

it("a check cut short by going to another page counts as no answer at all", async () => {
  request.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
  header();
  request.mockReturnValueOnce(new Promise(() => {}));
  page.pathname = "/courses";
  header();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(request.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([true, false]);
  expect(header()).toEqual(UNKNOWN);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(failures)("a member stays a member when a later check fails: %s", async (_how, failed) => {
  expect(await settled(member)).toEqual(MEMBER);
  later();
  expect(await settled(failed)).toEqual(MEMBER);
  // And again on the next page, which checks once more.
  later();
  page.pathname = "/courses";
  expect(await settled(failed)).toEqual(MEMBER);
});

it.each(failures)(
  "a first check that fails offers sign-in and no prices: %s",
  async (_how, failed) => {
    expect(await settled(failed)).toEqual(FAILED_FIRST);
    later();
    expect(await settled(failed)).toEqual(FAILED_FIRST);
    later();
    expect(await settled(nobody)).toEqual(SIGNED_OUT);
  },
);

it("somebody whose first check failed is a member again after the next good one", async () => {
  await settled(async () => new Response(null, { status: 500 }));
  later();
  expect(await settled(member)).toEqual(MEMBER);
});

it("somebody who signed out in another tab is signed out after the next good check", async () => {
  await settled(member);
  later();
  await settled(async () => new Response(null, { status: 500 }));
  later();
  expect(await settled(nobody)).toEqual(SIGNED_OUT);
  // A failure after that doesn't bring the member back.
  later();
  expect(await settled(async () => new Response(null, { status: 500 }))).toEqual(SIGNED_OUT);
});

it("a failed check waits its minute like any other", async () => {
  await settled(async () => new Response(null, { status: 500 }));
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledOnce();
});

const withClaim = () => {
  const response = member();
  response.headers.set("X-Egghead-Claim-Lessons", "1");
  return response;
};
const methods = () => request.mock.calls.map(([, init]) => init?.method ?? "GET");

it("still claims watched lessons, a second time when told to, and then refreshes", async () => {
  const claims = [202, 204].map((status) => new Response(null, { status }));
  request.mockResolvedValueOnce(withClaim());
  for (const claim of claims) request.mockResolvedValueOnce(claim);
  header();
  await vi.waitFor(() => expect(page.router.refresh).toHaveBeenCalledOnce());
  expect(methods()).toEqual(["GET", "POST", "POST"]);
  expect(header()).toEqual(MEMBER);
});

it("a claim that fails leaves the header alone and refreshes nothing", async () => {
  request.mockResolvedValueOnce(withClaim()).mockRejectedValueOnce(new TypeError("offline"));
  header();
  await vi.waitFor(() => expect(methods()).toEqual(["GET", "POST"]));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(MEMBER);
  expect(page.router.refresh).not.toHaveBeenCalled();
});

it("a failed check claims nothing, whatever its body and headers say", async () => {
  const failed = Response.json(
    { displayName: "Synthetic", hasProSubscription: true },
    { status: 500, headers: { "X-Egghead-Claim-Lessons": "1" } },
  );
  expect(await settled(() => failed)).toEqual(FAILED_FIRST);
  expect(methods()).toEqual(["GET"]);
});
