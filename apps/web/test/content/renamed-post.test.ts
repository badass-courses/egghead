// An old address of a post whose title changed, on every page that can be asked for it.
// Which posts count as public is in listing.mysql.test.ts, on a real database.
import { cacheLife, cacheTag } from "next/cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  lesson: vi.fn(),
  course: vi.fn(),
  show: vi.fn(),
  content: vi.fn(),
  other: vi.fn(),
  list: vi.fn(),
  row: vi.fn(),
}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute: async (_sql: string, params: string[]) => [[await io.row(...params)].filter(Boolean)],
    query: async () => [[{ Field: "slug" }]],
    end: vi.fn(),
  }),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonById: io.lesson,
  getLessonBySlug: io.lesson,
  getLessonStaticParams: vi.fn(),
  getStandaloneLessonStaticParams: vi.fn(),
}));
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: io.course,
  getCourseLesson: () => null,
  getCourseLessonStaticParams: vi.fn(),
  getCourseStaticParams: vi.fn(),
}));
vi.mock("../../src/content/podcast", () => ({
  getPodcastEpisode: () => null,
  getPodcastEpisodeBySlug: async () => null,
  getPodcastEpisodeStaticParams: vi.fn(),
  getPodcastShowBySlug: io.show,
  getPodcastShowStaticParams: vi.fn(),
}));
vi.mock("../../src/content/public-resource", () => ({
  getPublicContentBySlug: io.content,
  getPublicContentStaticParams: vi.fn(),
}));
vi.mock("../../src/content/old-lesson-address", () => ({ otherContentPath: io.other }));
vi.mock("../../src/content/old-address", () => ({ oldAddressTarget: io.list }));
vi.mock("../../src/content/course-page", () => ({ CoursePageStatic: () => null }));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseLessonProgressExperience: () => null,
  CourseProgressCurriculumExperience: () => null,
}));
vi.mock("../../src/content/lesson-page", () => ({
  CourseLessonPageStatic: () => null,
  LessonAccessExperience: () => null,
  LessonEmbedPageStatic: () => null,
  LessonFactsExperience: () => null,
  LessonPlayerExperience: () => null,
  StandaloneLessonPageStatic: () => null,
}));
vi.mock("../../src/content/podcast-page", () => ({
  PodcastEpisodePageStatic: () => null,
  PodcastShowPageStatic: () => null,
}));
vi.mock("../../src/content/public-resource-page", () => ({ PublicContentPage: () => null }));

import EntryPage from "../../src/app/[slug]/[entry]/page";
import RootPage from "../../src/app/[slug]/page";
import BlogPage from "../../src/app/blog/[slug]/page";
import CoursePage from "../../src/app/courses/[course]/page";
import EmbedPage from "../../src/app/lessons/[slug]/embed/page";
import LessonPage from "../../src/app/lessons/[slug]/page";
import PodcastPage from "../../src/app/podcasts/[slug]/page";
import TalkPage from "../../src/app/talks/[slug]/page";

const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
const goes = (path: string, status = 308) => `NEXT_REDIRECT;replace;${path};${status};`;
const open = {
  "": (slug: string) => RootPage({ params: Promise.resolve({ slug }) }),
  "a-course/": (entry: string) =>
    EntryPage({ params: Promise.resolve({ slug: "a-course", entry }) }),
  "lessons/": (slug: string) => LessonPage({ params: Promise.resolve({ slug }) }),
  "lessons/…/embed": (slug: string) => EmbedPage({ params: Promise.resolve({ slug }) }),
  "courses/": (course: string) => CoursePage({ params: Promise.resolve({ course }) }),
  "podcasts/": (slug: string) => PodcastPage({ params: Promise.resolve({ slug }) }),
  "talks/": (slug: string) => TalkPage({ params: Promise.resolve({ slug }) }),
  "blog/": (slug: string) => BlogPage({ params: Promise.resolve({ slug }) }),
};
type Page = keyof typeof open;
const pages = Object.keys(open).filter((page): page is Page => page in open);
async function thrown(page: Page, slug: string) {
  try {
    await open[page](slug);
  } catch (error) {
    if (error instanceof Error && "digest" in error) return error.digest;
    throw error;
  }
  return "a page";
}

/** What the site has: one post by its id, and its page under today's name. */
function published(kind: string, path: string) {
  const slug = path.slice(path.lastIndexOf("/") + 1);
  io.row.mockImplementation((id: string) => (id === "post_abc12" ? { slug, kind } : undefined));
  const reader = kind === "lesson" ? io.lesson : io.other;
  const answer = kind === "lesson" ? { slug, canonicalPath: path } : path;
  reader.mockImplementation(async (asked: string) => (asked === slug ? answer : null));
}

beforeEach(() => {
  for (const read of Object.values(io)) read.mockResolvedValue(null);
});
afterEach(() => {
  vi.resetAllMocks();
});

describe("the old address of a post with a new title", () => {
  it.each<[string, string, Page[]]>([
    ["lesson", "/a-course/new-words~abc12", ["", "a-course/", "lessons/", "talks/"]],
    ["lesson", "/new-words~abc12", ["", "a-course/", "lessons/", "talks/"]],
    ["course", "/new-words~abc12", ["", "a-course/", "courses/"]],
    ["podcast", "/a-show/new-words~abc12", ["", "a-course/", "podcasts/"]],
    ["article", "/new-words~abc12", ["", "a-course/", "blog/"]],
    ["talk", "/new-words~abc12", ["", "a-course/", "talks/"]],
  ])("a %s: leads to %s, and only from a page of its kind", async (kind, path, from) => {
    published(kind, path);
    const player = kind === "lesson" ? goes("/lessons/new-words~abc12/embed", 307) : NOT_FOUND;
    const answers = await Promise.all(pages.map((page) => thrown(page, "old-words~abc12")));
    expect(Object.fromEntries(pages.map((page, index) => [page, answers[index]]))).toEqual(
      Object.fromEntries(
        pages.map((page) => [
          page,
          page === "lessons/…/embed" ? player : from.includes(page) ? goes(path) : NOT_FOUND,
        ]),
      ),
    );
  });

  it.each([
    ["no post has the ending", "old-words~zzzzz"],
    ["there is no ending", "old-words"],
    ["the ending is too short", "old-words~abc1"],
    ["the ending is too long", "old-words~abc123"],
    ["the ending has a capital", "old-words~ABC12"],
    ["the ending has another sign", "old-words~abc_2"],
    ["something comes after it", "old-words~abc12-more"],
    ["the whole name is too long", `${"a".repeat(155)}~abc12`],
  ])("a 404 everywhere when %s", async (_why, slug) => {
    published("lesson", "/new-words~abc12");
    const answers = await Promise.all(pages.map((page) => thrown(page, slug)));
    expect(answers).toEqual(pages.map(() => NOT_FOUND));
    // Only an ending of the right shape costs a lookup.
    const asked = io.row.mock.calls.flat().filter((id) => String(id).startsWith("post_"));
    expect([...new Set(asked)]).toEqual(slug.endsWith("~zzzzz") ? ["post_zzzzz"] : []);
  });

  it("a 404 when the post's own page doesn't open", async () => {
    published("lesson", "/new-words~abc12");
    io.lesson.mockResolvedValue(null);
    expect(await thrown("", "old-words~abc12")).toBe(NOT_FOUND);
    published("course", "/new-words~abc12");
    io.other.mockResolvedValue(null);
    expect(await thrown("courses/", "old-words~abc12")).toBe(NOT_FOUND);
  });

  it("never leads to itself, in capitals neither", async () => {
    published("course", "/New-Words~abc12");
    expect(await thrown("", "New-Words~abc12")).toBe(NOT_FOUND);
    expect(await thrown("", "new-words~abc12")).toBe(NOT_FOUND);
    published("lesson", "/a-course/new-words~abc12");
    io.lesson.mockResolvedValueOnce(null);
    expect(await thrown("a-course/", "new-words~abc12")).toBe(NOT_FOUND);
  });

  it("a page of that name today wins, and nobody looks for the ending", async () => {
    published("lesson", "/new-words~abc12");
    io.course.mockResolvedValue({ canonicalPath: "/in-use" });
    expect(await thrown("", "old-words~abc12")).toBe("a page");
    expect(await thrown("courses/", "old-words~abc12")).toBe(goes("/in-use"));
    io.content.mockResolvedValue({ canonicalPath: "/in-use" });
    expect(await thrown("blog/", "old-words~abc12")).toBe(goes("/in-use"));
    io.other.mockResolvedValue("/in-use");
    expect(await thrown("lessons/", "old-words~abc12")).toBe(goes("/in-use"));
    expect(io.row).not.toHaveBeenCalled();
  });

  it("a name somebody wrote down wins", async () => {
    published("lesson", "/new-words~abc12");
    io.list.mockResolvedValue("/written-down");
    expect(await thrown("lessons/", "old-words~abc12")).toBe(goes("/written-down"));
    expect(io.row).not.toHaveBeenCalled();
  });

  it("a written name that got a new title itself still opens the player", async () => {
    published("lesson", "/new-words~abc12");
    io.list.mockResolvedValue("/a-course/old-words~abc12");
    expect(await thrown("lessons/…/embed", "written-down")).toBe(
      goes("/lessons/new-words~abc12/embed", 307),
    );
    published("article", "/new-words~abc12");
    io.lesson.mockResolvedValue(null);
    expect(await thrown("lessons/…/embed", "written-down")).toBe(NOT_FOUND);
  });
});

describe("how long an answer is kept", () => {
  it("a hit for hours, and a save of that post clears it", async () => {
    published("course", "/new-words~abc12");
    await thrown("courses/", "old-words~abc12");
    expect(vi.mocked(cacheLife).mock.calls).toEqual([["hours"]]);
    expect(vi.mocked(cacheTag).mock.calls).toEqual([
      ["egghead-content"],
      ["egghead-lesson-id:post_abc12"],
    ]);
  });

  it("a miss for a minute, without a tag of its own", async () => {
    await thrown("courses/", "old-words~abc12");
    expect(vi.mocked(cacheLife).mock.calls).toEqual([[{ stale: 60, revalidate: 60, expire: 300 }]]);
    expect(vi.mocked(cacheTag).mock.calls).toEqual([["egghead-content"]]);
  });

  it.each(pages)("/%s stays an error, not a 404, when the post can't be read", async (page) => {
    io.row.mockRejectedValue(new Error("database down"));
    await expect(open[page]("old-words~abc12")).rejects.toThrow(/^database down$/);
    expect(cacheLife).not.toHaveBeenCalled();
  });
});
