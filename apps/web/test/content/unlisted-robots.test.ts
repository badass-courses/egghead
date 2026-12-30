// Every page that can show something unlisted asks search engines to leave it out.
import { beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  content: vi.fn(),
  course: vi.fn(),
  lesson: vi.fn(),
  show: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: io.course,
  getCourseLesson: (course: { lessons?: unknown[] }) => course.lessons?.[0] ?? null,
  getCourseLessonStaticParams: vi.fn(),
  getCourseStaticParams: vi.fn(),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonById: io.lesson,
  getLessonBySlug: io.lesson,
  getStandaloneLessonStaticParams: vi.fn(),
}));
vi.mock("../../src/content/podcast", () => ({
  getPodcastEpisode: (show: { episodes?: unknown[] }) => show.episodes?.[0] ?? null,
  getPodcastEpisodeStaticParams: vi.fn(),
  getPodcastShowBySlug: io.show,
  getPodcastShowStaticParams: vi.fn(),
}));
vi.mock("../../src/content/public-resource", () => ({
  getPublicContentBySlug: io.content,
  getPublicContentStaticParams: vi.fn(),
}));
vi.mock("../../src/content/course-page", () => ({ CoursePageStatic: () => null }));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseLessonProgressExperience: () => null,
  CourseProgressCurriculumExperience: () => null,
}));
vi.mock("../../src/content/lesson-page", () => ({
  CourseLessonPageStatic: () => null,
  LessonAccessExperience: () => null,
  LessonPlayerExperience: () => null,
  LessonFactsExperience: () => null,
  StandaloneLessonPageStatic: () => null,
}));
vi.mock("../../src/content/podcast-page", () => ({
  PodcastEpisodePageStatic: () => null,
  PodcastShowPageStatic: () => null,
}));
vi.mock("../../src/content/public-resource-page", () => ({ PublicContentPage: () => null }));

import { generateMetadata as entryMetadata } from "../../src/app/[slug]/[entry]/page";
import { generateMetadata as rootMetadata } from "../../src/app/[slug]/page";
import { getPublicContentMetadata } from "../../src/content/public-route";
import { isUnlisted } from "../../src/content/publication";

const page = (unlisted: boolean) => ({
  title: "A page",
  description: "",
  canonicalPath: "/a-page",
  unlisted,
  people: [],
  instructors: [],
  lessons: [],
  family: "article",
  state: "published",
});
const root = () => rootMetadata({ params: Promise.resolve({ slug: "a-page" }) });
const entry = () =>
  entryMetadata({ params: Promise.resolve({ slug: "a-course", entry: "a-page" }) });

beforeEach(() => {
  io.content.mockReset().mockResolvedValue(null);
  io.course.mockReset().mockResolvedValue(null);
  io.lesson.mockReset().mockResolvedValue(null);
  io.show.mockReset().mockResolvedValue(null);
});

const kinds = [
  ["a course", () => root(), (unlisted: boolean) => io.course.mockResolvedValue(page(unlisted))],
  ["an article", () => root(), (unlisted: boolean) => io.content.mockResolvedValue(page(unlisted))],
  ["a lesson", () => root(), (unlisted: boolean) => io.lesson.mockResolvedValue(page(unlisted))],
  [
    "a lesson in a public course",
    () => entry(),
    (unlisted: boolean) => {
      io.course.mockResolvedValue({ ...page(false), lessons: [page(false)] });
      io.lesson.mockResolvedValue(page(unlisted));
    },
  ],
  ["a podcast", () => root(), (unlisted: boolean) => io.show.mockResolvedValue(page(unlisted))],
  [
    "an episode of a public podcast",
    () => entry(),
    (unlisted: boolean) =>
      io.show.mockResolvedValue({ ...page(false), episodes: [page(unlisted)] }),
  ],
  [
    "a talk or another page with its own route",
    () =>
      getPublicContentMetadata({
        canonicalPrefix: "/talks",
        families: ["talk"],
        label: "Talk",
        slug: "a-page",
      }),
    (unlisted: boolean) => io.content.mockResolvedValue(page(unlisted)),
  ],
] as const;

it.each(kinds)("%s: only the unlisted one stays out of search engines", async (_, read, store) => {
  store(true);
  expect((await read()).robots).toEqual({ index: false, follow: true });
  store(false);
  expect((await read()).robots).toBeNull();
});

it("a public lesson in an unlisted course may be found", async () => {
  io.course.mockResolvedValue({ ...page(true), lessons: [page(false)] });
  io.lesson.mockResolvedValue(page(false));
  expect((await entry()).robots).toBeNull();
});

it("names the page in the home course as the original, whichever page is open", async () => {
  io.course.mockResolvedValue({
    ...page(false),
    lessons: [{ ...page(false), canonicalPath: "/this-course/a-page" }],
  });
  io.lesson.mockResolvedValue({ ...page(false), canonicalPath: "/home-course/a-page" });
  const head = await entry();
  expect(head.alternates?.canonical).toBe("https://egghead.io/home-course/a-page");
  expect(head.openGraph?.url).toBe("https://egghead.io/home-course/a-page");
});

it("is not unlisted without a value", () => {
  expect(isUnlisted({})).toBe(false);
});

it.each([null, "", "null", "public", "pro", "indexed", "private", true])(
  "is not unlisted: %j",
  (visibility) => {
    expect(isUnlisted({ visibility })).toBe(false);
  },
);

it.each(["unlisted", "UNLISTED", " unlisted "])("is unlisted: %j", (visibility) => {
  expect(isUnlisted({ visibility })).toBe(true);
});
