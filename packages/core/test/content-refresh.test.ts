import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  contentRefresh,
  contentRefreshes,
  contentRefreshKey,
  sendContentRefresh,
} from "../src/content-refresh";
import { CONTENT_REFRESH_PATH, verifyMembershipRequest } from "../src/membership-request";

const KEY = contentRefreshKey("a".repeat(64)) ?? "";
const SAVED = { ids: ["post_1"], slugs: ["first~1"] };
const sent: Request[] = [];
const answers = vi.fn<() => Promise<Response>>();
const status = (code: number) => async () => new Response(null, { status: code });
const signatures = () => sent.map((request) => request.headers.get("x-membership-signature"));

beforeEach(() => {
  vi.useFakeTimers();
  sent.length = 0;
  answers.mockReset();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    sent.push(new Request(url, init));
    return answers();
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends a request egghead.io accepts", async () => {
  answers.mockImplementation(status(204));
  expect(await sendContentRefresh(SAVED, KEY)).toBe(true);
  expect(sent.map((request) => request.url)).toEqual(["https://egghead.io/api/content-refresh"]);
  const [request] = sent;
  if (!request) throw new Error("Nothing sent");
  const signed = await verifyMembershipRequest(request, CONTENT_REFRESH_PATH, KEY);
  expect(signed?.input).toEqual(SAVED);
});

it("tries twice more after a fault, each time with a new signature", async () => {
  answers.mockRejectedValueOnce(new Error("no answer")).mockImplementationOnce(status(503));
  answers.mockImplementation(status(204));
  const done = sendContentRefresh(SAVED, KEY);
  await vi.advanceTimersByTimeAsync(999);
  expect(sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await done).toBe(true);
  expect(new Set(signatures()).size).toBe(3);
});

it("gives up after three tries", async () => {
  answers.mockImplementation(status(500));
  const done = sendContentRefresh(SAVED, KEY);
  await vi.runAllTimersAsync();
  expect(await done).toBe(false);
  expect(sent).toHaveLength(3);
});

it.each([400, 401, 404])("doesn't repeat a request that was refused (%s)", async (code) => {
  answers.mockImplementation(status(code));
  expect(await sendContentRefresh(SAVED, KEY)).toBe(false);
  expect(sent).toHaveLength(1);
});

it("splits a long course into requests egghead.io accepts, and leaves out what it would refuse", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `post_${i}`);
  const slugs = ids.map((id) => `${id}~slug`);
  const requests = contentRefreshes(["not/an/id", ...ids, ...ids], [...slugs, "", "one,two"]);
  expect(requests.map((request) => request.ids.length)).toEqual([16, 16, 8]);
  expect(requests.flatMap((request) => request.ids)).toEqual(ids);
  expect(requests.flatMap((request) => request.slugs)).toEqual(slugs);
  for (const request of requests) expect(contentRefresh.safeParse(request).success).toBe(true);
  expect(contentRefreshes(["not/an/id"], [])).toEqual([]);
});
