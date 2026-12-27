import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  lesson: vi.fn(),
  course: vi.fn(),
  other: vi.fn(),
  show: vi.fn(),
  episode: vi.fn(),
  content: vi.fn(),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonBySlug: io.lesson,
  getLessonStaticParams: vi.fn(),
}));
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: io.course,
  getCourseStaticParams: vi.fn(),
}));
vi.mock("../../src/content/old-lesson-address", () => ({ otherContentPath: io.other }));
vi.mock("../../src/content/podcast", () => ({
  getPodcastShowBySlug: io.show,
  getPodcastEpisodeBySlug: io.episode,
}));
vi.mock("../../src/content/public-resource", () => ({
  getPublicContentBySlug: io.content,
  getPublicContentStaticParams: vi.fn(),
}));
vi.mock("../../src/content/public-resource-page", () => ({ PublicContentPage: () => null }));

import CoursePage from "../../src/app/courses/[course]/page";
import LessonPage from "../../src/app/lessons/[slug]/page";
import PodcastPage from "../../src/app/podcasts/[slug]/page";
import TalkPage from "../../src/app/talks/[slug]/page";
import names from "../../src/routing/former-names.json";
import { formerNameDestination, type RenamedKind } from "../../src/routing/former-names";
import {
  contentGapDestination,
  courseHomeDestination,
  movedPageDestination,
} from "../../src/routing/legacy-redirects";
import { replacedLessonDestination } from "../../src/routing/replaced-lessons";

const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
const goes = (path: string, status = 308) => `NEXT_REDIRECT;replace;${path};${status};`;
const open = {
  lessons: (slug: string) => LessonPage({ params: Promise.resolve({ slug }) }),
  talks: (slug: string) => TalkPage({ params: Promise.resolve({ slug }) }),
  podcasts: (slug: string) => PodcastPage({ params: Promise.resolve({ slug }) }),
  courses: (course: string) => CoursePage({ params: Promise.resolve({ course }) }),
};
async function thrown(page: keyof typeof open, slug: string) {
  try {
    await open[page](slug);
  } catch (error) {
    if (error instanceof Error && "digest" in error) return error.digest;
    throw error;
  }
  return "a page";
}

beforeEach(() => {
  for (const read of Object.values(io)) read.mockResolvedValue(null);
});
afterEach(() => {
  vi.resetAllMocks();
});

const [lessonName = "", lessonPath = ""] =
  Object.entries(names.lesson).find(([, to]) => !to.startsWith("/lessons/")) ?? [];
const [waitingName = "", waitingPath = ""] =
  Object.entries(names.lesson).find(([, to]) => to.startsWith("/lessons/")) ?? [];

// A search, or home: what the content gaps have for a lesson that isn't here yet.
const WAITING = /^\/(?:q(?:[/?].*)?)?$/;

const leaves = (path: string) =>
  contentGapDestination(path) ??
  courseHomeDestination(path) ??
  movedPageDestination(path) ??
  replacedLessonDestination(path);

describe("a former name", () => {
  it.each(["lessons", "talks"] as const)("of a lesson leads to it under /%s/", async (page) => {
    expect(await thrown(page, lessonName)).toBe(goes(lessonPath));
    expect(await thrown(page, lessonName.toUpperCase())).toBe(goes(lessonPath));
    // Known without asking the database for anything else.
    expect(io.other).not.toHaveBeenCalled();
  });

  it("of a course leads to it", async () => {
    expect(await thrown("courses", "abcs-of-d3")).toBe(
      goes("/build-interactive-javascript-charts-with-d3-v4"),
    );
  });

  it("of a podcast leads to it", async () => {
    const [name = "", to = ""] = Object.entries(names.podcast)[0] ?? [];
    expect(await thrown("podcasts", name)).toBe(goes(to));
  });

  it("of a lesson that isn't here yet goes where its current address goes, for now", async () => {
    const gap = contentGapDestination(waitingPath) ?? "";
    expect(gap).toMatch(WAITING);
    expect(await thrown("lessons", waitingName)).toBe(goes(gap, 307));
  });

  it("belongs to one kind only", async () => {
    expect(await thrown("courses", lessonName)).toBe(NOT_FOUND);
    expect(await thrown("podcasts", lessonName)).toBe(NOT_FOUND);
    expect(await thrown("lessons", "abcs-of-d3")).toBe(NOT_FOUND);
  });
});

it("a name in use today wins over a former one", async () => {
  io.lesson.mockResolvedValue({ canonicalPath: "/in-use" });
  io.course.mockResolvedValue({ canonicalPath: "/in-use" });
  io.content.mockResolvedValue({ canonicalPath: "/in-use" });
  expect(await thrown("lessons", lessonName)).toBe(goes("/in-use"));
  expect(await thrown("courses", "abcs-of-d3")).toBe(goes("/in-use"));
  expect(await thrown("podcasts", Object.keys(names.podcast)[0] ?? "")).toBe(goes("/in-use"));
  expect(await thrown("talks", lessonName)).toBe("a page");
});

it.each(["nothing-here", "constructor", "__proto__", "abcs-of-d"])(
  "%s is a 404 on every page",
  async (slug) => {
    expect(await thrown("lessons", slug)).toBe(NOT_FOUND);
    expect(io.other).toHaveBeenCalledExactlyOnceWith(slug);
    expect(await thrown("talks", slug)).toBe(NOT_FOUND);
    expect(await thrown("podcasts", slug)).toBe(NOT_FOUND);
    expect(await thrown("courses", slug)).toBe(NOT_FOUND);
  },
);

describe("every entry in the list", () => {
  const PREFIX = { course: "/courses/", lesson: "/lessons/", podcast: "/podcasts/" };
  const kinds: RenamedKind[] = ["course", "lesson", "podcast"];
  const entries = kinds.flatMap((kind) =>
    Object.keys(names[kind]).map((name) => ({ kind, name, from: PREFIX[kind] + name })),
  );
  it("is reached: nothing in front of the pages redirects its address", () => {
    expect(entries.length).toBeGreaterThan(1000);
    // A lesson's name also has a /talks/ address.
    const reached = ({ from, kind, name }: (typeof entries)[number]) =>
      !leaves(from) || (kind === "lesson" && !leaves("/talks/" + name));
    expect(entries.filter((entry) => !reached(entry))).toEqual([]);
  });

  it("is written the way it is looked up", () => {
    expect(entries.filter(({ name }) => !/^[a-z0-9_~-]+$/.test(name))).toEqual([]);
  });

  it("leads in one step to an address that stays", () => {
    const wrong = entries.filter(({ kind, name }) => {
      const found = formerNameDestination(kind, name);
      if (!found) return true;
      if (found.temporary) return !WAITING.test(found.path);
      if (!/^\/[a-z0-9]/.test(found.path)) return true;
      return /^\/(?:lessons|courses|podcasts|q)(?:\/|$)/.test(found.path) || leaves(found.path);
    });
    expect(wrong).toEqual([]);
  });
});
