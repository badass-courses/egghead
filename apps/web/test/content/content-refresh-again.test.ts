// Next's own `after` and `revalidateTag`, with only the stored pages replaced.
import "next/dist/server/node-environment-baseline";
import { contentRefreshKey } from "@egghead/core/content-refresh";
import { CONTENT_REFRESH_PATH, signMembershipRequest } from "@egghead/core/membership-request";
import { AfterContext } from "next/dist/server/after/after-context";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { POST } from "../../src/app/api/content-refresh/route";

const PAYMENT_KEY = "a".repeat(64);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", PAYMENT_KEY);
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Next's own types want a whole request here; this needs four fields of it. */
const call = (on: object, method: string, ...args: unknown[]): unknown =>
  Reflect.apply(Reflect.get(on, method), on, args);

/**
 * Next only carries out what is new since the answer. If an update ever stops
 * counting a tag that is cleared again as new, the second clearing does nothing, and
 * a page stored in between stays old for an hour.
 */
it("Next carries out the same clearing a second time, a minute after the answer", async () => {
  const cleared: [string[], unknown][] = [];
  const pending: Promise<unknown>[] = [];
  const onClose: (() => void)[] = [];
  const afterContext = new AfterContext({
    waitUntil: (work) => void pending.push(work),
    onClose: (callback) => void onClose.push(callback),
    onTaskError: undefined,
  });
  const store = {
    route: CONTENT_REFRESH_PATH,
    afterContext,
    cacheLifeProfiles: { max: { stale: 300, revalidate: 2_592_000, expire: 31_536_000 } },
    incrementalCache: {
      revalidateTag: async (tags: string[], how: unknown) => void cleared.push([tags, how]),
    },
  };
  const body = JSON.stringify({ ids: ["post-1"], slugs: ["name~abc12"] });
  const request = new Request(`https://egghead.io${CONTENT_REFRESH_PATH}`, {
    method: "POST",
    body,
    headers: signMembershipRequest(
      CONTENT_REFRESH_PATH,
      body,
      contentRefreshKey(PAYMENT_KEY) ?? "",
    ),
  });
  const run = async () => {
    expect((await POST(request)).status).toBe(204);
    await call(afterContext, "executeRevalidations", store);
  };
  const visit = { type: "request", phase: "action" };
  await call(workAsyncStorage, "run", store, () => call(workUnitAsyncStorage, "run", visit, run));
  const first = [...cleared];
  expect(first.flatMap(([tags]) => tags)).toContain("egghead-lesson-id:post-1");
  expect(first.map(([, how]) => how)).toEqual([{ expire: 0 }, { expire: 31_536_000 }]);

  // The answer is out.
  for (const callback of onClose) callback();
  await vi.advanceTimersByTimeAsync(59_000);
  expect(cleared).toEqual(first);
  await vi.advanceTimersByTimeAsync(1_000);
  await Promise.all(pending);
  expect(cleared).toEqual([...first, ...first]);
});
