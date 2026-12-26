import { existsSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { readInstructorFeed } from "./content";
import type { InstructorPodcastSource } from "./instructor-podcast-source";

const cacheTag = vi.fn();
const cacheLife = vi.fn();
vi.mock("next/cache", () => ({ cacheTag, cacheLife }));

const source = vi.fn<InstructorPodcastSource>(async () => null);
vi.mock("./instructor-podcast-source", () => ({ typesenseInstructorPodcastSource: source }));

const memberFeed = vi.fn<typeof readInstructorFeed>(async () => null);
vi.mock("./content", () => ({ readInstructorFeed: memberFeed }));

describe("/i/:slug/rss.xml cache boundary (judge #15)", () => {
  beforeEach(() => {
    cacheTag.mockClear();
    cacheLife.mockClear();
    source.mockClear();
  });

  it("rejects bad slugs before any cache tag or Typesense call", async () => {
    const { instructorPodcastXml } = await import("./cached");
    const results = await Promise.all(
      ["Ada", "x".repeat(500), "ada&&x:=y", "ada/../x", ""].map((slug) =>
        instructorPodcastXml(slug),
      ),
    );
    expect(results).toEqual([null, null, null, null, null]);
    expect(cacheTag).not.toHaveBeenCalled();
    expect(cacheLife).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
  });

  it("tags, queries and caches misses briefly for a slug-shaped id", async () => {
    const { instructorPodcastXml } = await import("./cached");
    await expect(instructorPodcastXml("ada-fixture")).resolves.toBeNull();
    expect(source).toHaveBeenCalledWith("ada-fixture");
    expect(cacheTag).toHaveBeenCalledWith("egghead-feed:instructor-podcast:ada-fixture");
    expect(cacheLife).toHaveBeenCalledTimes(1);
    expect(cacheLife).toHaveBeenCalledWith("minutes");
  });
});

const guids = (xml: string | null) => xml?.match(/<guid[^>]*>[^<]*<\/guid>/g);

// Both addresses share one cache entry, under the current one's tag.
const tagged = (kind: string, now: string) => [
  ["egghead-content"],
  [`egghead-feed:${kind}:${now}`],
];

describe("instructor feeds at a former address", () => {
  const former = [
    ["hiro", "hiroko-nishimura"],
    ["hiro-nishimura", "hiroko-nishimura"],
    ["kentcdodds", "kent-c-dodds"],
    ["matias-francisco-hernandez-arellano", "matias-hernandez"],
  ] as const;

  beforeEach(() => cacheTag.mockClear());

  it.each(former)("/i/%s/rss.xml has the same items as /i/%s/rss.xml", async (old, now) => {
    const { instructorPodcastXml } = await import("./cached");
    source.mockImplementation(async (slug) =>
      slug === now
        ? { instructorName: "Ada", documents: [{ path: "/lessons/a", title: "A" }] }
        : null,
    );
    const xml = await instructorPodcastXml(old);
    expect(cacheTag.mock.calls).toEqual(tagged("instructor-podcast", now));
    expect(guids(xml)).toEqual(["<guid>https://egghead.io/lessons/a</guid>"]);
    expect(guids(xml)).toEqual(guids(await instructorPodcastXml(now)));
  });

  it.each(former)("/instructors/%s/feed is the feed of %s, and links there", async (old, now) => {
    const { instructorFeedXml } = await import("./cached");
    memberFeed.mockImplementation(async (slug) => ({
      instructor: { slug, fullName: "Ada", bioShort: "", avatarUrl: null },
      entries: [],
    }));
    const xml = await instructorFeedXml(old);
    expect(cacheTag.mock.calls).toEqual(tagged("instructor", now));
    expect(memberFeed).toHaveBeenLastCalledWith(now);
    expect(xml).toContain(`/instructors/${now}?`);
    expect(xml).toBe(await instructorFeedXml(now));
  });

  // "constructor" is a property of every plain object.
  it.each(["constructor", "ada-fixture"])("looks up %s as given", async (slug) => {
    const { instructorFeedXml, instructorPodcastXml } = await import("./cached");
    source.mockImplementation(async () => null);
    memberFeed.mockImplementation(async () => null);
    expect(await instructorPodcastXml(slug)).toBeNull();
    expect(source).toHaveBeenLastCalledWith(slug);
    expect(await instructorFeedXml(slug)).toBeNull();
    expect(memberFeed).toHaveBeenLastCalledWith(slug);
  });
});

describe("feed channel image (judge #25)", () => {
  it("points at an image this app serves from public/", async () => {
    const { PRO_FEED_IMAGE_URL, RAILS_FEED_HOST } = await import("./rails-parity");
    expect(PRO_FEED_IMAGE_URL.startsWith(`${RAILS_FEED_HOST}/`)).toBe(true);
    const path = PRO_FEED_IMAGE_URL.slice(RAILS_FEED_HOST.length);
    expect(existsSync(join(import.meta.dirname, "../../public", path))).toBe(true);
  });
});
