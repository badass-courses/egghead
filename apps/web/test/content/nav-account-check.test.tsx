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
const page = vi.hoisted(() => {
  /** The form on this page, if it has one, and whether it was just sent. */
  const form: { is: "sign-out" | "name" | null; pending: boolean } = { is: null, pending: false };
  return { pathname: "/", form, router: { push: vi.fn(), refresh: vi.fn() } };
});
vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-dom")>()),
  useFormStatus: () => ({ pending: page.form.pending }),
}));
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

/** What the header does with a document that has shown a personal page. */
const dropPersonalPages = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/not-kept", () => ({ dropPersonalPages }));

import { NavAccountFollows } from "../../src/app/nav-account-follows";
import { SiteNavWithAccount } from "../../src/app/site-nav-with-account";

const MINUTE = 60_000;
const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
/** An answer for this account. Without a key it's from a server that doesn't say which one. */
const says = (displayName: string | null, accountKey?: string | null) =>
  Response.json({ displayName, hasProSubscription: displayName !== null, accountKey });
const member = () => says("Synthetic", "key-of-a");
const renamed = () => says("Renamed", "key-of-a");
const another = () => says("Somebody Else", "key-of-b");
const nobody = () => says(null, null);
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

/** No answer, until the browser gives the request up. */
const silent = (_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
/** A good answer whose body never ends. */
const endless = async (_url: string, init?: RequestInit) =>
  new Response(
    new ReadableStream({
      start(body) {
        init?.signal?.addEventListener("abort", () => body.error(init.signal?.reason));
      },
    }),
  );

/** Everything the header drew in this test. */
const shownHtml: string[] = [];
function header() {
  hooks.turn.slot = 0;
  hooks.turn.effect = 0;
  const html = renderToStaticMarkup(
    <>
      <SiteNavWithAccount />
      {page.form.is ? <NavAccountFollows signsOut={page.form.is === "sign-out"} /> : null}
    </>,
  );
  shownHtml.push(html);
  // What is gone from the page stops after the header's own effects, and before any starts.
  for (const gone of hooks.kept.effects.splice(hooks.turn.effect)) gone.stop?.();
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

/** What this tab stored, in order. Null is for taking it away again. */
const stored: [string, string | null][] = [];
const localStorage = {
  setItem: (key: string, value: string) => {
    stored.push([key, value]);
  },
  removeItem: (key: string) => {
    stored.push([key, null]);
  },
};
/** The browser tells a tab what another one stored. */
const heard = (key: string | null, newValue: string | null) =>
  window.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hooks.kept.slots.length = 0;
  hooks.kept.effects.length = 0;
  hooks.turn.due.length = 0;
  page.pathname = "/";
  page.form.is = null;
  page.form.pending = false;
  page.router.refresh.mockReset();
  request.mockReset().mockRejectedValue(new Error("Not expected"));
  vi.stubGlobal("React", React);
  stored.length = 0;
  shownHtml.length = 0;
  dropPersonalPages.mockReset();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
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
  request.mockImplementationOnce(silent);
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

/** The browser shows this page again: from memory, or loaded like any other. */
const shown = (persisted: boolean) =>
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));

it("a page brought back from memory drops the name and checks once, whatever the minute says", async () => {
  await settled(member);
  let answer: ((response: Response) => void) | undefined;
  request.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  shown(true);
  expect(header()).toEqual(UNKNOWN);
  window.dispatchEvent(new Event("focus"));
  expect(header()).toEqual(UNKNOWN);
  expect(request).toHaveBeenCalledTimes(2);
  answer?.(nobody());
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(SIGNED_OUT);
  // The next time it comes back it asks again, and a member is a member.
  request.mockResolvedValueOnce(member());
  shown(true);
  header();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(MEMBER);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(failures)("no name stays when that check fails: %s", async (_how, failed) => {
  await settled(member);
  request.mockImplementationOnce(failed);
  shown(true);
  header();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(FAILED_FIRST);
  expect(request).toHaveBeenCalledTimes(2);
});

it("an answer from before the page was left doesn't count", async () => {
  let early: ((response: Response) => void) | undefined;
  request.mockReturnValueOnce(new Promise((resolve) => (early = resolve)));
  header();
  request.mockResolvedValueOnce(nobody());
  shown(true);
  // It comes before the header is drawn again.
  early?.(member());
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(UNKNOWN);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(header()).toEqual(SIGNED_OUT);
});

it("a page that was loaded, or reached inside the site, asks no more than before", async () => {
  await settled(member);
  shown(false);
  page.pathname = "/courses";
  expect(header()).toEqual(MEMBER);
  expect(request).toHaveBeenCalledOnce();
});

it("a failed check waits its minute like any other", async () => {
  await settled(async () => new Response(null, { status: 500 }));
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  ["no answer", silent],
  ["a body that never ends", endless],
])("a check that takes longer than ten seconds has failed: %s", async (_how, hanging) => {
  await settled(member);
  later();
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
  request.mockImplementationOnce(hanging);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(9_900);
  // Still open, so nothing else is asked.
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  expect(header()).toEqual(MEMBER);
  // The minute counts from its start, 10.1 seconds ago, and not from its end.
  await vi.advanceTimersByTimeAsync(MINUTE - 10_200);
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
  // Then the next one goes out, and counts.
  await vi.advanceTimersByTimeAsync(200);
  request.mockResolvedValueOnce(nobody());
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(5);
  expect(request).toHaveBeenCalledTimes(3);
  expect(header()).toEqual(SIGNED_OUT);
});

it("a first check that takes too long offers sign-in and no prices", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  request.mockImplementationOnce(silent);
  header();
  await vi.advanceTimersByTimeAsync(9_900);
  expect(header()).toEqual(UNKNOWN);
  await vi.advanceTimersByTimeAsync(200);
  expect(header()).toEqual(FAILED_FIRST);
});

it("an answered check leaves no timer behind, and its claim has no limit", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  request.mockResolvedValueOnce(withClaim());
  let claimed: ((response: Response) => void) | undefined;
  request.mockReturnValueOnce(new Promise((resolve) => (claimed = resolve)));
  header();
  await vi.advanceTimersByTimeAsync(5);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(page.router.refresh).not.toHaveBeenCalled();
  claimed?.(new Response(null, { status: 204 }));
  await vi.advanceTimersByTimeAsync(5);
  expect(page.router.refresh).toHaveBeenCalledOnce();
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

const answered = () => new Promise((resolve) => setTimeout(resolve, 5));
/** A member on a page with this form. */
async function memberAt(form: "sign-out" | "name") {
  page.pathname = "/profile";
  page.form.is = form;
  expect(await settled(member)).toEqual(MEMBER);
  expect(request).toHaveBeenCalledOnce();
}
function send() {
  page.form.pending = true;
  header();
  return header();
}
/** The action is over and has led home, in the same document. */
function home() {
  page.form.is = null;
  page.form.pending = false;
  page.pathname = "/";
  header();
  return header();
}

it("signing out takes the name away at once, and asks once more", async () => {
  await memberAt("sign-out");
  // Not before the server has answered: until then they are signed in.
  expect(send()).toEqual(MEMBER);
  request.mockResolvedValueOnce(nobody());
  expect(home()).toEqual(FAILED_FIRST);
  await answered();
  expect(header()).toEqual(SIGNED_OUT);
  expect(request).toHaveBeenCalledTimes(2);
  // The minute counts again from there.
  page.pathname = "/courses";
  expect(header()).toEqual(SIGNED_OUT);
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([...failures, ["no answer yet", () => new Promise<Response>(() => {})] as const])(
  "signing out never leaves the name there when the check after it fails: %s",
  async (_how, failed) => {
    await memberAt("sign-out");
    send();
    request.mockImplementationOnce(failed);
    expect(home()).toEqual(FAILED_FIRST);
    await answered();
    expect(header()).toEqual(FAILED_FIRST);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("a check from before signing out can't bring the name back", async () => {
  await memberAt("sign-out");
  later();
  let answer: ((response: Response) => void) | undefined;
  request.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
  send();
  request.mockReturnValueOnce(new Promise(() => {}));
  // The old answer arrives just as the form's page goes, before the header is drawn again.
  page.form.is = null;
  header();
  answer?.(member());
  await answered();
  expect(header()).toEqual(FAILED_FIRST);
  expect(request).toHaveBeenCalledTimes(3);
});

const LATER = 5_000;
/** Timers stand still from here, and the header is drawn whenever they have run. */
const stopTheClock = () =>
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });
async function after(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  header();
  await vi.advanceTimersByTimeAsync(0);
  return header();
}
const failing = async () => new Response(null, { status: 503 });
/** Half an hour on the same page. Nothing more may be asked by itself. */
async function nothingMore(checks: number) {
  expect(request).toHaveBeenCalledTimes(checks);
  await after(30 * MINUTE);
  expect(request).toHaveBeenCalledTimes(checks);
  expect(vi.getTimerCount()).toBe(0);
}

it("a page left while the sign-out still runs: the name goes for good with the later check", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  // The session is still there when the first check comes.
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(nobody());
  expect(home()).toEqual(FAILED_FIRST);
  expect(await after(5)).toEqual(MEMBER);
  expect(await after(LATER - 100)).toEqual(MEMBER);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await after(200)).toEqual(SIGNED_OUT);
  await nothingMore(3);
});

it("a sign-out that didn't get through, and nor did the check: the name is back later", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockImplementationOnce(failing).mockResolvedValueOnce(member());
  page.form.pending = false;
  header();
  expect(await after(5)).toEqual(FAILED_FIRST);
  expect(await after(LATER)).toEqual(MEMBER);
  await nothingMore(3);
});

it("a sign-out that is over with the name still there is looked at once more", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(member());
  page.form.pending = false;
  header();
  expect(header()).toEqual(FAILED_FIRST);
  expect(await after(5)).toEqual(MEMBER);
  expect(await after(LATER)).toEqual(MEMBER);
  await nothingMore(3);
});

it("both checks after a sign-out fail: no third by itself, but the next page asks", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockImplementationOnce(failing).mockImplementationOnce(failing);
  home();
  await after(5);
  expect(await after(LATER)).toEqual(FAILED_FIRST);
  await nothingMore(3);
  // Neither has used up the minute.
  request.mockImplementationOnce(failing).mockResolvedValueOnce(member());
  window.dispatchEvent(new Event("focus"));
  await after(5);
  page.pathname = "/courses";
  header();
  expect(await after(5)).toEqual(MEMBER);
  // That was an answer, so the minute counts again.
  window.dispatchEvent(new Event("focus"));
  await nothingMore(5);
});

it("the next page needn't wait for the later check, which goes once the sign-out is certain", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(member());
  home();
  await after(5);
  page.pathname = "/courses";
  header();
  // Still the member: this one came too early as well, and the later check stays.
  expect(await after(5)).toEqual(MEMBER);
  expect(vi.getTimerCount()).toBe(1);
  request.mockResolvedValueOnce(nobody());
  page.pathname = "/lessons";
  header();
  expect(await after(5)).toEqual(SIGNED_OUT);
  await nothingMore(4);
});

it("a check that hangs is given up first, and then made once more", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockImplementationOnce(silent).mockResolvedValueOnce(nobody());
  home();
  await after(10_100);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await after(LATER)).toEqual(SIGNED_OUT);
  await nothingMore(3);
});

it("a new name whose page was left early gets one later check, whatever the first one says", async () => {
  await memberAt("name");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(renamed());
  expect(home()).toEqual(MEMBER);
  expect(await after(5)).toEqual(MEMBER);
  expect((await after(LATER)).account).toMatch(/^Renamed\s+Pro$/);
  await nothingMore(3);
});

it("a new name whose check fails is looked at once more", async () => {
  await memberAt("name");
  stopTheClock();
  send();
  request.mockImplementationOnce(failing).mockResolvedValueOnce(renamed());
  page.form.pending = false;
  header();
  expect(await after(5)).toEqual(MEMBER);
  expect((await after(LATER)).account).toMatch(/^Renamed\s+Pro$/);
  await nothingMore(3);
});

it("no later check once the header itself is gone", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockImplementationOnce(failing);
  home();
  await after(5);
  expect(vi.getTimerCount()).toBe(1);
  for (const effect of hooks.kept.effects.splice(0)) effect.stop?.();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(request).toHaveBeenCalledTimes(2);
});

it("a second press starts over, with one later check for both", async () => {
  await memberAt("name");
  stopTheClock();
  const press = async (form: "sign-out" | "name") => {
    page.form.is = form;
    send();
    request.mockImplementationOnce(failing);
    page.form.pending = false;
    header();
    return after(5);
  };
  expect(await press("name")).toEqual(MEMBER);
  await after(2_000);
  expect(await press("sign-out")).toEqual(FAILED_FIRST);
  expect(vi.getTimerCount()).toBe(1);
  request.mockResolvedValueOnce(nobody());
  await after(LATER);
  expect(header()).toEqual(SIGNED_OUT);
  await nothingMore(4);
});

it("a new name that is through doesn't settle a sign-out that is still open", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  // The page is left while the session is still there.
  request.mockResolvedValueOnce(member());
  home();
  expect(await after(5)).toEqual(MEMBER);
  page.form.is = "name";
  header();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(nobody());
  page.form.pending = false;
  header();
  // This answer still has the name, so the later check has to come.
  expect(await after(5)).toEqual(MEMBER);
  expect(vi.getTimerCount()).toBe(1);
  expect(await after(LATER)).toEqual(SIGNED_OUT);
  await nothingMore(4);
});

it("a settled change is over: a check that fails after it is like any other", async () => {
  await memberAt("name");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member());
  page.form.pending = false;
  header();
  await after(5);
  await after(MINUTE);
  request.mockImplementationOnce(failing);
  window.dispatchEvent(new Event("focus"));
  await after(5);
  // It has used up the minute, and nothing asks again by itself.
  window.dispatchEvent(new Event("focus"));
  await nothingMore(3);
});

const KEY = "egghead-signed-out";

it("tells the other tabs once the server says that nobody is signed in, and keeps nothing", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(nobody());
  home();
  await after(5);
  // Still signed in, so there's nothing to tell yet.
  expect(stored).toEqual([]);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  // The others hear of it first: this document may be on its way out after that.
  dropPersonalPages.mockImplementationOnce(() => expect(stored).toHaveLength(2));
  await after(LATER);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  expect(stored).toEqual([
    [KEY, expect.stringMatching(/^\d+$/)],
    [KEY, null],
  ]);
  await after(MINUTE);
  request.mockResolvedValueOnce(nobody());
  window.dispatchEvent(new Event("focus"));
  await after(5);
  expect(stored).toHaveLength(2);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
});

it.each([
  ["a new name", "name", member, 0],
  // Signed out somewhere else, so only this document drops what it has.
  ["a new name, and nobody is signed in any more", "name", nobody, 1],
  ["a sign-out that didn't get through", "sign-out", member, 0],
] as const)("tells the other tabs nothing about %s", async (_what, form, answer, drops) => {
  await memberAt(form);
  stopTheClock();
  send();
  request.mockImplementation(async () => answer());
  page.form.pending = false;
  header();
  await after(5);
  await after(LATER);
  expect(stored).toEqual([]);
  expect(dropPersonalPages).toHaveBeenCalledTimes(drops);
});

it("a browser that lets us store nothing signs out all the same", async () => {
  vi.stubGlobal(
    "window",
    Object.defineProperty(new EventTarget(), "localStorage", {
      get: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
    }),
  );
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(nobody());
  home();
  expect(await after(5)).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  // The answer has settled it, so there's no later check either.
  await nothingMore(2);
});

it("a sign-out in another tab shows here at once, without asking", async () => {
  expect(await settled(member)).toEqual(MEMBER);
  // Not for anything else that's stored, nor when the value goes again.
  heard("another-key", "1");
  heard(KEY, null);
  heard(null, null);
  expect(header()).toEqual(MEMBER);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  heard(KEY, "1");
  expect(header()).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  // This tab passes nothing on, and its next check comes a minute after the last.
  expect(stored).toEqual([]);
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledOnce();
  later();
  expect(await settled(member)).toEqual(MEMBER);
});

it("finds out by its own check that nobody is signed in any more: drops personal pages, once", async () => {
  await settled(member);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  later();
  expect(await settled(nobody)).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  // Nobody signed out here, so there's nothing to tell the others.
  expect(stored).toEqual([]);
});

it("somebody else is signed in by now: drops personal pages, once", async () => {
  await settled(member);
  later();
  expect((await settled(another)).account).toMatch(/^Somebody Else/);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  later();
  await settled(another);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  expect(stored).toEqual([]);
});

it("somebody else with the same name is still somebody else", async () => {
  await settled(member);
  later();
  expect(await settled(() => says("Synthetic", "key-of-b"))).toEqual(MEMBER);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
});

it("a name without saying which account drops nothing, and nothing is forgotten", async () => {
  await settled(member);
  later();
  // The name and the rest show as usual.
  expect((await settled(() => says("Somebody Else"))).account).toMatch(/^Somebody Else/);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  later();
  await settled(member);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  later();
  await settled(another);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
});

it("nobody is nobody, also from a server that doesn't say which account: dropped once", async () => {
  await settled(member);
  later();
  expect(await settled(() => says(null))).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  later();
  await settled(() => says(null));
  expect(dropPersonalPages).toHaveBeenCalledOnce();
});

it("the account's key stays out of the page", async () => {
  await settled(member);
  expect(JSON.stringify(header())).toContain("Synthetic");
  expect(shownHtml.at(-1)).toContain("Synthetic");
  expect(shownHtml.join()).not.toContain("key-of-");
  expect(JSON.stringify(request.mock.calls)).not.toContain("key-of-");
});

it("somebody else sends a form in this tab: drops personal pages", async () => {
  await memberAt("name");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(another());
  page.form.pending = false;
  header();
  expect((await after(5)).account).toMatch(/^Somebody Else/);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
});

it("somebody else is there before this tab's own sign-out is confirmed: drops them too", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(another());
  home();
  await after(5);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  expect(stored).toEqual([]);
});

it.each([
  ["at once", true, [renamed]],
  ["with the later check, because the page was left early", false, [member, renamed]],
  ["with the later check, after one that failed", true, [() => failing(), renamed]],
  ["only after both checks", false, [member, member, renamed]],
] as const)("a new name drops nothing: it comes %s", async (_when, over, answers) => {
  await memberAt("name");
  stopTheClock();
  send();
  for (const give of answers) request.mockImplementationOnce(async () => give());
  if (over) {
    page.form.pending = false;
    header();
  } else home();
  await after(5);
  await after(LATER);
  await after(MINUTE);
  if (answers.length === 3) window.dispatchEvent(new Event("focus"));
  expect((await after(5)).account).toMatch(/^Renamed/);
  expect(dropPersonalPages).not.toHaveBeenCalled();
});

it("a new name drops nothing either when it comes before the form is idle", async () => {
  await memberAt("name");
  later();
  send();
  // A check of the minute, while the form still runs.
  expect((await settled(renamed)).account).toMatch(/^Renamed/);
  expect(dropPersonalPages).not.toHaveBeenCalled();
});

it.each(["here", "in another tab"])(
  "signed out %s, and then somebody signs in: the account before that is no second reason",
  async (where) => {
    await memberAt("sign-out");
    stopTheClock();
    if (where === "here") {
      send();
      request.mockResolvedValueOnce(nobody());
      home();
      await after(5);
    } else heard(KEY, "1");
    expect(dropPersonalPages).toHaveBeenCalledOnce();
    await after(MINUTE);
    request.mockResolvedValueOnce(another());
    window.dispatchEvent(new Event("focus"));
    expect((await after(5)).account).toMatch(/^Somebody Else/);
    expect(dropPersonalPages).toHaveBeenCalledOnce();
  },
);

it("nobody from the start is never a reason to load the page again", async () => {
  await settled(nobody);
  later();
  await settled(nobody);
  expect(dropPersonalPages).not.toHaveBeenCalled();
});

it.each(failures)("%s after a name drops nothing", async (_what, failure) => {
  await settled(member);
  later();
  expect(await settled(failure)).toEqual(MEMBER);
  expect(dropPersonalPages).not.toHaveBeenCalled();
});

it("a sign-out whose last check still had the name: the next answer without one drops them", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member()).mockResolvedValueOnce(member());
  home();
  await after(5);
  expect(await after(LATER)).toEqual(MEMBER);
  expect(dropPersonalPages).not.toHaveBeenCalled();
  await after(MINUTE);
  request.mockResolvedValueOnce(nobody());
  window.dispatchEvent(new Event("focus"));
  expect(await after(5)).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  await nothingMore(4);
});

it("signed out before any answer came: the one that confirms it drops them", async () => {
  page.pathname = "/profile";
  page.form.is = "sign-out";
  stopTheClock();
  request.mockImplementationOnce(silent);
  header();
  send();
  request.mockImplementation(async () => nobody());
  home();
  expect(await after(5)).toEqual(SIGNED_OUT);
  expect(dropPersonalPages).toHaveBeenCalledOnce();
  expect(stored).toHaveLength(2);
});

it("an answer from before the other tab's sign-out can't bring the name back", async () => {
  await settled(member);
  later();
  let answer: ((response: Response) => void) | undefined;
  request.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  window.dispatchEvent(new Event("focus"));
  heard(KEY, "1");
  answer?.(member());
  await answered();
  expect(header()).toEqual(SIGNED_OUT);
  expect(request).toHaveBeenCalledTimes(2);
});

it("signed in again before the other tab's word arrives: the next focus shows the name", async () => {
  await settled(member);
  later();
  request.mockReturnValueOnce(new Promise(() => {}));
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(2);
  // The word comes late, and drops the check that knows better.
  heard(KEY, "1");
  expect(header()).toEqual(SIGNED_OUT);
  request.mockResolvedValueOnce(member());
  window.dispatchEvent(new Event("focus"));
  await answered();
  expect(header()).toEqual(MEMBER);
  // That one counts, so the minute holds again.
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(3);
});

it("a sign-out in another tab ends this tab's own later check", async () => {
  await memberAt("sign-out");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(member());
  home();
  expect(await after(5)).toEqual(MEMBER);
  expect(vi.getTimerCount()).toBe(1);
  heard(KEY, "1");
  expect(header()).toEqual(SIGNED_OUT);
  await nothingMore(2);
});

it("a header that is gone hears nothing from other tabs", async () => {
  await settled(member);
  const removed = vi.spyOn(window, "removeEventListener");
  for (const effect of hooks.kept.effects.splice(0)) effect.stop?.();
  expect(removed.mock.calls.map(([name]) => name)).toContain("storage");
});

it("a new name is there at once, and the old one stays until then", async () => {
  await memberAt("name");
  stopTheClock();
  send();
  request.mockResolvedValueOnce(renamed());
  page.form.pending = false;
  header();
  expect(header()).toEqual(MEMBER);
  expect((await after(5)).account).toMatch(/^Renamed\s+Pro$/);
  await nothingMore(2);
});

it("a form nobody sent changes nothing when its page goes", async () => {
  await memberAt("sign-out");
  expect(home()).toEqual(MEMBER);
  expect(request).toHaveBeenCalledOnce();
});
