// What Slack or X reads on a content page.
import type { Metadata } from "next";
import { beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  content: vi.fn(),
  course: vi.fn(),
  lesson: vi.fn(),
  show: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/font/google", () => ({ Nunito: () => ({}), Caveat: () => ({}) }));
vi.mock("../../src/app/site-nav-with-account", () => ({ SiteNavWithAccount: () => null }));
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
  getPodcastEpisode: (show: { episodes: unknown[] }) => show.episodes[0],
  getPodcastEpisodeStaticParams: vi.fn(),
  getPodcastShowBySlug: io.show,
  getPodcastShowStaticParams: vi.fn(),
}));
vi.mock("../../src/content/public-resource", async (original) => ({
  ...(await original<typeof import("../../src/content/public-resource")>()),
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
import { metadata as layout } from "../../src/app/layout";
import { metadata as home } from "../../src/app/page";
import { type ContentIndexFamily, contentIndexMetadata } from "../../src/content/content-index";
import { getPublicContentMetadata } from "../../src/content/public-route";
import { finishedTags, PICTURE_TAGS } from "./finished-tags";

const tagsOf = (page: Metadata) => finishedTags(layout, page);

/** Everything a page says about itself, with a poster it must not show. */
const page = (title: string, more: object = {}) => ({
  title,
  description: `About ${title}`,
  canonicalPath: `/${title}`,
  imageUrl: "https://image.mux.com/PAID/thumbnail.jpg",
  videoPosterUrl: "https://image.mux.com/PAID/thumbnail.jpg",
  creatorImage: "https://example.invalid/PAID.jpg",
  unlisted: false,
  ...more,
});
const root = () => rootMetadata({ params: Promise.resolve({ slug: "a-page" }) });
const entry = () =>
  entryMetadata({ params: Promise.resolve({ slug: "a-collection", entry: "a-page" }) });
const talk = () =>
  getPublicContentMetadata({
    canonicalPrefix: "/talks",
    families: ["talk"],
    label: "Talk",
    slug: "a-page",
  });

beforeEach(() => {
  for (const read of Object.values(io)) read.mockReset().mockResolvedValue(null);
});

const kinds = [
  ["course", root, "it", (unlisted) => io.course.mockResolvedValue(page("it", { unlisted }))],
  ["article", root, "it", (unlisted) => io.content.mockResolvedValue(page("it", { unlisted }))],
  ["lesson", root, "it", (unlisted) => io.lesson.mockResolvedValue(page("it", { unlisted }))],
  [
    "lesson in a course",
    entry,
    "it | whole",
    (unlisted) => {
      io.course.mockResolvedValue(page("whole", { lessons: [page("it")] }));
      io.lesson.mockResolvedValue(page("it", { unlisted }));
    },
  ],
  ["talk", talk, "it", (unlisted) => io.content.mockResolvedValue(page("it", { unlisted }))],
] satisfies [string, () => Promise<Metadata>, string, (unlisted: boolean) => void][];

const podcasts = [
  ["podcast show", root, "it", () => io.show.mockResolvedValue(page("it"))],
  [
    "podcast episode",
    entry,
    "it | whole",
    () => io.show.mockResolvedValue(page("whole", { episodes: [page("it")] })),
  ],
] satisfies [string, () => Promise<Metadata>, string, () => void][];

const about = (title: string) => ({
  title: `${title} | egghead`,
  description: "About it",
  canonical: "https://egghead.io/it",
  "og:title": "it",
  "og:description": "About it",
  "og:url": "https://egghead.io/it",
  "og:type": "article",
  "twitter:title": "it",
  "twitter:description": "About it",
});

it.each([...kinds, ...podcasts])("a shared %s shows egghead's picture", async (...kind) => {
  const [, read, title, store] = kind;
  store(false);
  expect(await tagsOf(await read())).toEqual({ ...about(title), ...PICTURE_TAGS });
});

it.each(kinds)("an unlisted %s still stays out of search", async (_, read, title, store) => {
  store(true);
  expect(await tagsOf(await read())).toEqual({
    ...about(title),
    ...PICTURE_TAGS,
    robots: "noindex, follow",
  });
});

const families: [ContentIndexFamily, string][] = [
  ["article", "/blog"],
  ["campaign", "/campaigns"],
  ["case-study", "/case-studies"],
  ["course", "/courses"],
  ["lesson", "/lessons"],
  ["podcast", "/podcasts"],
  ["success-story", "/success-stories"],
  ["talk", "/talks"],
];
it.each(families)("the list of every %s shows it too", async (family, path) => {
  const metadata = contentIndexMetadata(family);
  const tags = await tagsOf(metadata);
  expect(tags).toMatchObject({ ...PICTURE_TAGS, canonical: `https://egghead.io${path}` });
  expect(tags["og:url"]).toBe(`https://egghead.io${path}`);
  expect(tags["title"]).toBe(`${tags["og:title"]} | egghead`);
  expect(tags["twitter:title"]).toBe(tags["og:title"]);
});

it("the home page keeps its own words", async () => {
  expect(await tagsOf(home)).toMatchObject({
    ...PICTURE_TAGS,
    "og:title": "egghead.io - Learn Web Development from Expert Developers",
    "og:site_name": "egghead.io",
    "og:type": "website",
    "twitter:site": "@eggheadio",
  });
});

// Not on anybody's own page, and not where nothing is.
const without = [
  [
    "someone's own page",
    async () => ({ title: "Invoices | egghead", robots: { index: false, follow: false } }),
  ],
  ["an address with nothing behind it", root],
  ["a lesson that isn't in the course", entry],
  ["a talk that doesn't exist", talk],
] satisfies [string, () => Promise<Metadata>][];
it.each(without)("%s has no tag for sharing", async (_, read) => {
  const names = Object.keys(await tagsOf(await read()));
  expect(names).toContain("title");
  expect(names.filter((name) => /^(og|twitter):/.test(name))).toEqual([]);
});
