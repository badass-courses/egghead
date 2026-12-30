import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real readers on a database that has nothing, or fails at one of the lookups.
const database = vi.hoisted(() => ({ opened: 0, failsAt: 0, connects: false }));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/lesson-page", () => ({
  LessonAccessExperience: () => null,
  LessonEmbedPageStatic: () => null,
}));
vi.mock("../../src/content/public-resource-page", () => ({ PublicContentPage: () => null }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => {
    database.opened += 1;
    const fails = database.opened === database.failsAt;
    if (fails && !database.connects) throw new Error("database down");
    const read = (rows: object[]) => async () => {
      if (fails) throw new Error("database down");
      return [rows];
    };
    return { query: read([{ Field: "slug" }]), execute: read([]), end: vi.fn() };
  },
}));

import CoursePage from "../../src/app/courses/[course]/page";
import EmbedPage from "../../src/app/lessons/[slug]/embed/page";
import LessonPage from "../../src/app/lessons/[slug]/page";
import PodcastPage from "../../src/app/podcasts/[slug]/page";
import TalkPage from "../../src/app/talks/[slug]/page";
import names from "../../src/routing/former-names.json";

const [lesson = ""] =
  Object.entries(names.lesson).find(([, to]) => !to.startsWith("/lessons/")) ?? [];
const [course = ""] = Object.keys(names.course);
const [podcast = ""] = Object.keys(names.podcast);
const params = Promise.resolve({ slug: lesson });
const pages = [
  { page: "lessons", open: () => LessonPage({ params }), lookups: 2, found: "NEXT_REDIRECT" },
  { page: "embed", open: () => EmbedPage({ params }), lookups: 3, found: "NEXT_HTTP_ERROR" },
  { page: "talks", open: () => TalkPage({ params }), lookups: 1, found: "NEXT_REDIRECT" },
  {
    page: "courses",
    open: () => CoursePage({ params: Promise.resolve({ course }) }),
    lookups: 1,
    found: "NEXT_REDIRECT",
  },
  {
    page: "podcasts",
    open: () => PodcastPage({ params: Promise.resolve({ slug: podcast }) }),
    lookups: 3,
    found: "NEXT_REDIRECT",
  },
];

beforeEach(() => {
  database.opened = 0;
  database.failsAt = 0;
});
afterEach(() => {
  vi.clearAllMocks();
});

it.each(pages)("$page asks the list after $lookups lookups", async ({ open, lookups, found }) => {
  await expect(open()).rejects.toMatchObject({ digest: expect.stringMatching(`^${found}`) });
  expect(database.opened).toBe(lookups);
});

it.each(
  pages.flatMap((page) =>
    Array.from({ length: page.lookups }, (_, index) => index + 1).flatMap((failsAt) =>
      [true, false].map((connects) => ({ page: page.page, open: page.open, failsAt, connects })),
    ),
  ),
)(
  "$page stays an error when lookup $failsAt fails (connects: $connects)",
  async ({ open, failsAt, connects }) => {
    Object.assign(database, { failsAt, connects });
    // Next's redirect and 404 are errors with a digest. This has to be the database's own.
    await expect(open()).rejects.toThrow(/^database down$/);
  },
);
