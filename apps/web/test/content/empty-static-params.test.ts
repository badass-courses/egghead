import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_STATIC_PARAM } from "../../src/content/static-params";

const io = vi.hoisted(() => ({
  courses: vi.fn<() => Promise<{ slug: string }[]>>(),
  lessons: vi.fn<() => Promise<{ slug: string }[]>>(),
  standalone: vi.fn<() => Promise<{ slug: string }[]>>(),
  shows: vi.fn<() => Promise<{ slug: string }[]>>(),
  public: vi.fn<() => Promise<{ slug: string }[]>>(),
  courseEntries: vi.fn<() => Promise<{ collection: string; entry: string }[]>>(),
  episodes: vi.fn<() => Promise<{ collection: string; entry: string }[]>>(),
  lookup: vi.fn(() => {
    throw new Error("Placeholder reached content lookup or rendering");
  }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  permanentRedirect: () => {
    throw new Error("Unexpected redirect");
  },
}));
vi.mock("../../src/content/course", () => ({
  getCourseStaticParams: io.courses,
  getCourseLessonStaticParams: io.courseEntries,
  getCourseBySlug: io.lookup,
  getCourseLesson: io.lookup,
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonStaticParams: io.lessons,
  getStandaloneLessonStaticParams: io.standalone,
  getLessonBySlug: io.lookup,
  getLessonById: io.lookup,
}));
vi.mock("../../src/content/podcast", () => ({
  getPodcastShowStaticParams: io.shows,
  getPodcastEpisodeStaticParams: io.episodes,
  getPodcastShowBySlug: io.lookup,
  getPodcastEpisodeBySlug: io.lookup,
  getPodcastEpisode: io.lookup,
}));
vi.mock("../../src/content/public-resource", () => ({
  getPublicContentStaticParams: io.public,
  getPublicContentBySlug: io.lookup,
}));
vi.mock("../../src/content/public-route", () => ({
  getPublicContentMetadata: io.lookup,
  renderPublicContentRoute: io.lookup,
}));
vi.mock("../../src/routing/article-alias", () => ({
  articleCanonicalPathForLegacySlug: io.lookup,
}));
vi.mock("../../src/content/course-page", () => ({ CoursePageStatic: io.lookup }));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseProgressCurriculumExperience: io.lookup,
  CourseLessonProgressExperience: io.lookup,
}));
vi.mock("../../src/content/lesson-page", () => ({
  LessonAccessExperience: io.lookup,
  StandaloneLessonPageStatic: io.lookup,
  CourseLessonPageStatic: io.lookup,
  LessonPlayerExperience: () => null,
  LessonFactsExperience: io.lookup,
  LessonEmbedPageStatic: io.lookup,
}));
vi.mock("../../src/content/podcast-page", () => ({
  PodcastShowPageStatic: io.lookup,
  PodcastEpisodePageStatic: io.lookup,
}));

const routes = [
  {
    path: "/[slug]",
    load: () => import("../../src/app/[slug]/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "course" }, { slug: "show" }, { slug: "lesson" }, { slug: "public" }],
  },
  {
    path: "/[slug]/[entry]",
    load: () => import("../../src/app/[slug]/[entry]/page"),
    empty: { slug: EMPTY_STATIC_PARAM, entry: EMPTY_STATIC_PARAM },
    populated: [
      { slug: "course", entry: "lesson" },
      { slug: "show", entry: "episode" },
    ],
  },
  {
    path: "/courses/[course]",
    load: () => import("../../src/app/courses/[course]/page"),
    empty: { course: EMPTY_STATIC_PARAM },
    populated: [{ course: "course" }],
  },
  {
    path: "/lessons/[slug]",
    load: () => import("../../src/app/lessons/[slug]/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "lesson" }],
  },
  {
    path: "/lessons/[slug]/embed",
    load: () => import("../../src/app/lessons/[slug]/embed/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "lesson" }],
  },
  {
    path: "/blog/[slug]",
    load: () => import("../../src/app/blog/[slug]/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "public" }],
  },
  {
    path: "/case-studies/[slug]",
    load: () => import("../../src/app/case-studies/[slug]/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "public" }],
  },
  {
    path: "/podcasts/[slug]",
    load: () => import("../../src/app/podcasts/[slug]/page"),
    empty: { slug: EMPTY_STATIC_PARAM },
    populated: [{ slug: "public" }],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  for (const read of [io.courses, io.lessons, io.standalone, io.shows, io.public])
    read.mockResolvedValue([]);
  io.courseEntries.mockResolvedValue([]);
  io.episodes.mockResolvedValue([]);
});

describe.each(routes)("empty preview $path", (route) => {
  it("generates one placeholder with the correct route keys when all readers are empty", async () => {
    const page = await route.load();
    expect(await page.generateStaticParams()).toEqual([route.empty]);
  });
  it("404s the placeholder before any content lookup, redirect or rendering", async () => {
    const page = await route.load();
    const props = {
      params: Promise.resolve({
        slug: EMPTY_STATIC_PARAM,
        entry: EMPTY_STATIC_PARAM,
        course: EMPTY_STATIC_PARAM,
      }),
    };
    await expect(page.default(props)).rejects.toThrow("NEXT_NOT_FOUND");
    if ("generateMetadata" in page)
      await expect(page.generateMetadata(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(io.lookup).not.toHaveBeenCalled();
  });
  it("preserves populated production params without inserting the placeholder", async () => {
    io.courses.mockResolvedValue([{ slug: "course" }]);
    io.lessons.mockResolvedValue([{ slug: "lesson" }]);
    io.standalone.mockResolvedValue([{ slug: "lesson" }]);
    io.shows.mockResolvedValue([{ slug: "show" }]);
    io.public.mockResolvedValue([{ slug: "public" }]);
    io.courseEntries.mockResolvedValue([{ collection: "course", entry: "lesson" }]);
    io.episodes.mockResolvedValue([{ collection: "show", entry: "episode" }]);
    const page = await route.load();
    expect(await page.generateStaticParams()).toEqual(route.populated);
  });
});
it.each([
  { slug: EMPTY_STATIC_PARAM, entry: "lesson" },
  { slug: "course", entry: EMPTY_STATIC_PARAM },
])("404s either placeholder component in a collection entry: %j", async (params) => {
  const page = await import("../../src/app/[slug]/[entry]/page");
  await expect(page.default({ params: Promise.resolve(params) })).rejects.toThrow("NEXT_NOT_FOUND");
  expect(io.lookup).not.toHaveBeenCalled();
});
