import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentRefreshKey } from "@egghead/core/content-refresh";
import {
  CONTENT_REFRESH_PATH,
  MAX_REQUEST_BYTES,
  MEMBER_PATH,
  signMembershipRequest,
  verifyMembershipRequest,
} from "@egghead/core/membership-request";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ revalidateTag: vi.fn(), after: vi.fn() }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("next/cache", () => ({ revalidateTag: mocks.revalidateTag }));

import { maxDuration, POST } from "../../src/app/api/content-refresh/route";

const PAYMENT_KEY = "a".repeat(64);
const KEY = contentRefreshKey(PAYMENT_KEY) ?? "";
const ADDRESS = `https://egghead.io${CONTENT_REFRESH_PATH}`;
const SAVED = { ids: ["post-1"], slugs: ["new-name~abc12", "old-name~abc12"] };

let logs: unknown[][];
beforeEach(() => {
  mocks.revalidateTag.mockReset();
  mocks.after.mockReset();
  vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", PAYMENT_KEY);
  logs = [];
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void logs.push(args));
});

function signed(body: string, key = KEY, now?: number) {
  return new Request(ADDRESS, {
    method: "POST",
    body,
    headers: signMembershipRequest(CONTENT_REFRESH_PATH, body, key, now),
  });
}
const cleared = (how: unknown) =>
  mocks.revalidateTag.mock.calls
    .filter(([, given]) => JSON.stringify(given) === JSON.stringify(how))
    .map(([tag]) => String(tag))
    .toSorted();

async function refused(request: Request, status: number) {
  const response = await POST(request);
  expect(response.status).toBe(status);
  expect(await response.text()).toBe("");
  expect(mocks.revalidateTag).not.toHaveBeenCalled();
  expect(mocks.after).not.toHaveBeenCalled();
  expect(logs).toEqual([]);
}

it("what was saved expires at once, under its old address too; lists follow", async () => {
  const response = await POST(signed(JSON.stringify(SAVED)));
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
  expect(cleared({ expire: 0 })).toEqual(
    [
      "egghead-lesson-id:post-1",
      "egghead-transcript:post-1",
      ...["new-name~abc12", "old-name~abc12"].flatMap((slug) => [
        `egghead-lesson:${slug}`,
        `egghead-course:${slug}`,
        `egghead-public-content:${slug}`,
        `egghead-podcast-show:${slug}`,
        `egghead-podcast-episode:${slug}`,
        `egghead-feed:course:${slug}`,
        `egghead-feed:playlist:${slug}`,
      ]),
    ].toSorted(),
  );
  expect(cleared("max")).toEqual([
    "egghead-content-index:article",
    "egghead-content-index:campaign",
    "egghead-content-index:case-study",
    "egghead-content-index:course",
    "egghead-content-index:lesson",
    "egghead-content-index:podcast",
    "egghead-content-index:success-story",
    "egghead-content-index:talk",
    "egghead-feed:pro",
    "egghead-feed:public",
    "egghead-home",
    "egghead-instructors",
    "egghead-search",
    "egghead-sitemap",
  ]);
  // How much, never what.
  expect(logs).toEqual([['{"event":"content.refresh","ids":1,"slugs":2}']]);
});

/**
 * Cached functions that a save doesn't clear, and why. Any other one needs at least
 * one tag that a save does clear.
 */
const NOT_CLEARED = {
  "read while building": [
    "getCourseLessonStaticParams",
    "getCourseStaticParams",
    "getLessonStaticParams",
    "getPodcastEpisodeStaticParams",
    "getPodcastShowStaticParams",
    "getPublicContentStaticParams",
    "getStandaloneLessonStaticParams",
  ],
  "shows what it's given, so changed content is a new entry": [
    "ContentIndexPage",
    "CourseLessonPageStatic",
    "CoursePageStatic",
    "drawCard",
    "LessonEmbedPageStatic",
    "MarkdownContent",
    "PodcastEpisodePageStatic",
    "PodcastShowPageStatic",
    "PublicContentPage",
    "StandaloneLessonPageStatic",
    "StaticMarkdownPage",
  ],
  "holds only an address, and has shared tags so that random ones add none": [
    "findOldAddress",
    "findOtherContent",
    "suffixedArticleSlug",
  ],
  "an instructor's feed with lesson videos, for members; a save doesn't name its author": [
    "cachedInstructorFeedXml",
  ],
  "an instructor's feed without videos; a save doesn't name its author": [
    "cachedInstructorPodcastXml",
  ],
};

it("a save clears every cached function, or it's named here with the reason", async () => {
  const source = join(import.meta.dirname, "../../src");
  const cached = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .flatMap((file) => {
      const code = readFileSync(join(source, file), "utf8");
      return Array.from(code.matchAll(/^ *["']use cache[^"']*["'];?$/gm), ({ index }) => {
        const end = code.indexOf("\n}\n", index);
        const body = code.slice(index, end);
        const name = Array.from(code.slice(0, index).matchAll(/^.*?function (\w+)/gm)).at(-1)?.[1];
        // `egghead-lesson:${slug}` counts by what comes before the slug.
        const tags = Array.from(body.matchAll(/cacheTag\(([^)]*)\)/g), ([, given]) =>
          Array.from((given ?? "").matchAll(/"([^"]*)"|`([^`$]*)/g), ([, all, start]) => ({
            all,
            start,
          })),
        ).flat();
        return { name: name ?? `${file} as a whole`, tags };
      });
    });
  expect(cached.length).toBeGreaterThan(30);

  await POST(signed(JSON.stringify(SAVED)));
  const names = mocks.revalidateTag.mock.calls.map(([tag]) => String(tag));
  const forgotten = cached
    .filter(
      ({ tags }) =>
        !tags.some(({ all, start }) =>
          start ? names.some((name) => name.startsWith(start)) : names.includes(all ?? ""),
        ),
    )
    .map(({ name }) => name);
  expect(forgotten.toSorted()).toEqual(Object.values(NOT_CLEARED).flat().toSorted());
});

it("clears the same tags once more after a minute, for a page that was just being made", async () => {
  vi.useFakeTimers();
  try {
    const response = await POST(signed(JSON.stringify(SAVED)));
    expect(response.status).toBe(204);
    const first = [...mocks.revalidateTag.mock.calls];
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const later: unknown = mocks.after.mock.calls[0]?.[0];
    if (typeof later !== "function") throw new Error("Nothing runs after the answer");
    const done: unknown = later();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(mocks.revalidateTag.mock.calls).toEqual(first);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(mocks.revalidateTag.mock.calls).toEqual([...first, ...first]);
    expect(maxDuration).toBeGreaterThan(60);
    expect(logs).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("the same request again only clears the same tags again", async () => {
  const body = JSON.stringify(SAVED);
  const headers = signMembershipRequest(CONTENT_REFRESH_PATH, body, KEY);
  const once = () => POST(new Request(ADDRESS, { method: "POST", body, headers }));
  expect((await once()).status).toBe(204);
  const first = [...mocks.revalidateTag.mock.calls];
  expect((await once()).status).toBe(204);
  expect(mocks.revalidateTag.mock.calls).toEqual([...first, ...first]);
});

it("the payment key can't sign a refresh, and the refresh key can't sign a payment", async () => {
  const body = JSON.stringify(SAVED);
  expect(KEY).toMatch(/^[a-f0-9]{64}$/);
  expect(KEY).not.toBe(PAYMENT_KEY);
  await refused(signed(body, PAYMENT_KEY), 401);

  const payment = new Request(`https://builder.egghead.io${MEMBER_PATH}`, {
    method: "POST",
    body,
    headers: signMembershipRequest(MEMBER_PATH, body, KEY),
  });
  expect(await verifyMembershipRequest(payment, MEMBER_PATH, PAYMENT_KEY)).toBeNull();
  // Not even with the right key: a signature names its path.
  const elsewhere = signMembershipRequest(MEMBER_PATH, body, KEY);
  await refused(new Request(ADDRESS, { method: "POST", body, headers: elsewhere }), 401);
});

it("refuses a request that is unsigned, changed, old or too large, without a word", async () => {
  const body = JSON.stringify(SAVED);
  await refused(new Request(ADDRESS, { method: "POST", body }), 401);
  const headers = signMembershipRequest(CONTENT_REFRESH_PATH, body, KEY);
  await refused(
    new Request(ADDRESS, { method: "POST", body: body.replace("post-1", "post-2"), headers }),
    401,
  );
  await refused(signed(body, KEY, Math.floor(Date.now() / 1000) - 31), 401);
  await refused(
    new Request(ADDRESS, { method: "POST", body: " ".repeat(MAX_REQUEST_BYTES + 1), headers }),
    401,
  );
  await refused(signed("{"), 401);
});

it.each([undefined, "", "short"])("doesn't exist without the key (%s)", async (key) => {
  vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", key);
  await refused(signed(JSON.stringify(SAVED)), 404);
});

it.each([
  ["nothing to clear", { ids: [], slugs: [] }],
  ["a tag of its own", { ...SAVED, tags: ["egghead-content"] }],
  ["a list missing", { ids: ["post-1"] }],
  ["an address with a slash", { ids: [], slugs: ["course/lesson"] }],
  ["an address with a comma", { ids: [], slugs: ["one,two"] }],
  ["an empty id", { ids: [""], slugs: [] }],
  ["an address that is too long", { ids: [], slugs: ["a".repeat(161)] }],
  ["too many", { ids: [], slugs: Array.from({ length: 17 }, (_, i) => `slug-${i}`) }],
])("refuses %s", (_, input) => refused(signed(JSON.stringify(input)), 400));

it("two full lists fit in one signed request", async () => {
  const body = JSON.stringify({
    ids: Array.from({ length: 16 }, (_, i) => String(i).padStart(64, "i")),
    slugs: Array.from({ length: 16 }, (_, i) => String(i).padStart(160, "s")),
  });
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
  expect((await POST(signed(body))).status).toBe(204);
});
