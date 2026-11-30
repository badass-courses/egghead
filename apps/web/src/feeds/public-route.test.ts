import { expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: vi.fn(),
}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("./content", () => ({
  readPublicFeedEntries: vi.fn(),
  readFeedCourse: vi.fn(),
  readInstructorFeed: vi.fn(),
  readProFeedLessons: vi.fn(),
}));

import { connection, NextRequest } from "next/server";

import { GET as publicFeed } from "../app/feed/route";
import { GET as lessonsFeed } from "../app/lessons/feed/route";
import { proxy } from "../proxy";
import { readPublicFeedEntries } from "./content";
import type { PublicFeedEntry } from "./feeds";
import { child, childText, children, parseXml } from "./xml-test-parser";

const entries: PublicFeedEntry[] = [
  {
    kind: "lesson",
    lesson: {
      id: "fixture-public-lesson",
      slug: "stable-public-lesson",
      title: "Public fixture lesson",
      summary: "A synthetic lesson for route coverage.",
      publishedAt: new Date("2024-03-05T17:00:00.000Z"),
      createdAt: new Date("2024-03-01T12:00:00.000Z"),
      durationSeconds: 180,
      instructorName: "Fixture Instructor",
      primaryTag: "javascript",
      muxPlaybackId: null,
      mp4FileSize: null,
    },
  },
];

it("legacy public-feed routes serve real RSS with a stable canonical GUID", async () => {
  vi.mocked(readPublicFeedEntries).mockResolvedValue(entries);
  const routes = [
    { path: "/feed", get: publicFeed },
    { path: "/lessons/feed", get: lessonsFeed },
  ];
  await Promise.all(
    routes.map(async ({ path, get }) => {
      const request = new NextRequest(`https://app.egghead.io${path}`, {
        headers: { host: "app.egghead.io" },
      });
      expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
      const response = await get();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
      const rss = parseXml(await response.text());
      expect(rss.name).toBe("rss");
      const channel = child(rss, "channel");
      expect(channel).toBeDefined();
      if (!channel) throw new Error("RSS channel missing");
      expect(children(channel, "item").map((item) => childText(item, "guid"))).toEqual([
        "https://egghead.io/lessons/stable-public-lesson",
      ]);
    }),
  );
  expect(connection).toHaveBeenCalledTimes(2);
  expect(readPublicFeedEntries).toHaveBeenCalledTimes(2);
});
