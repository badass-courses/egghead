import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  lesson: vi.fn(),
  course: vi.fn(),
  other: vi.fn(),
  show: vi.fn(),
  episode: vi.fn(),
  content: vi.fn(),
  list: vi.fn(),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonBySlug: io.lesson,
  getLessonStaticParams: vi.fn(),
}));
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: io.course,
  getCourseStaticParams: vi.fn(),
}));
vi.mock("../../src/content/old-address", () => ({ oldAddressTarget: io.list }));
// The ending of an address has its own tests in renamed-post.test.ts.
vi.mock("../../src/content/renamed-post", () => ({ renamedPost: async () => null }));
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
vi.mock("../../src/content/lesson-page", () => ({
  LessonAccessExperience: () => null,
  LessonEmbedPageStatic: () => null,
}));

import CoursePage from "../../src/app/courses/[course]/page";
import EmbedPage from "../../src/app/lessons/[slug]/embed/page";
import LessonPage from "../../src/app/lessons/[slug]/page";
import PodcastPage from "../../src/app/podcasts/[slug]/page";
import TalkPage from "../../src/app/talks/[slug]/page";
import names from "../../src/routing/former-names.json";
import { contentGapDestination } from "../../src/routing/legacy-redirects";

const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
const goes = (path: string, status = 308) => `NEXT_REDIRECT;replace;${path};${status};`;
const open = {
  lessons: (slug: string) => LessonPage({ params: Promise.resolve({ slug }) }),
  embed: (slug: string) => EmbedPage({ params: Promise.resolve({ slug }) }),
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

describe("a former name", () => {
  it.each(["lessons", "talks"] as const)("of a lesson leads to it under /%s/", async (page) => {
    expect(await thrown(page, lessonName)).toBe(goes(lessonPath));
    expect(await thrown(page, lessonName.toUpperCase())).toBe(goes(lessonPath));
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

describe("a player on another site", () => {
  const current = lessonPath.slice(lessonPath.lastIndexOf("/") + 1);

  it("under a former name goes to the lesson's player", async () => {
    io.lesson.mockImplementation(async (slug: string) => (slug === current ? { slug } : null));
    expect(await thrown("embed", lessonName)).toBe(goes(`/lessons/${current}/embed`, 307));
    expect(await thrown("embed", lessonName.toUpperCase())).toBe(
      goes(`/lessons/${current}/embed`, 307),
    );
  });

  it("is a 404 when the current page isn't a lesson", async () => {
    expect(await thrown("embed", lessonName)).toBe(NOT_FOUND);
    expect(io.lesson.mock.calls).toEqual([[lessonName], [current]]);
  });

  it("is a 404 while the lesson isn't here, not a search in a frame", async () => {
    expect(await thrown("embed", waitingName)).toBe(NOT_FOUND);
    expect(io.lesson).toHaveBeenCalledExactlyOnceWith(waitingName);
  });

  it("stays when the name is in use", async () => {
    io.lesson.mockResolvedValue({ slug: lessonName });
    expect(await thrown("embed", lessonName)).toBe("a page");
  });

  it("under an unknown name is a 404 after one lookup", async () => {
    expect(await thrown("embed", "nothing-here")).toBe(NOT_FOUND);
    expect(io.lesson).toHaveBeenCalledExactlyOnceWith("nothing-here");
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

it("a talk that is gone doesn't lead to itself", async () => {
  io.list.mockResolvedValue("/talks/a-talk");
  expect(await thrown("talks", "a-talk")).toBe(NOT_FOUND);
  expect(await thrown("talks", "A-Talk")).toBe(NOT_FOUND);
  expect(await thrown("talks", "older-talk")).toBe(goes("/talks/a-talk"));
  expect(await thrown("lessons", "a-talk")).toBe(goes("/talks/a-talk"));
});

it("a talk, article or podcast with the name today wins over the lesson that had it", async () => {
  io.other.mockResolvedValue("/in-use");
  expect(await thrown("lessons", lessonName)).toBe(goes("/in-use"));
  expect(await thrown("lessons", waitingName)).toBe(goes("/in-use"));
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

describe("a former name that only the list in the database has", () => {
  const asked = {
    lessons: "/lessons/",
    talks: "/lessons/",
    courses: "/courses/",
    podcasts: "/podcasts/",
  };
  const pages = ["lessons", "talks", "courses", "podcasts"] as const;

  it.each(pages)("leads from /%s/ to the page it has now", async (page) => {
    io.list.mockResolvedValue("/a-page-of-today");
    expect(await thrown(page, "A-Name-Of-Then")).toBe(goes("/a-page-of-today"));
    expect(io.list.mock.calls).toEqual([[`${asked[page]}a-name-of-then`]]);
  });

  it.each(["/", "/q", "/q/react"])("leads to %s for now only", async (path) => {
    io.list.mockResolvedValue(path);
    const answers = await Promise.all(pages.map((page) => thrown(page, "a-name-of-then")));
    expect(answers).toEqual(pages.map(() => goes(path, 307)));
  });

  it.each(pages)("stays a 404 under /%s/ when the list has nothing", async (page) => {
    expect(await thrown(page, "a-name-of-then")).toBe(NOT_FOUND);
    expect(io.list).toHaveBeenCalledOnce();
  });

  it("isn't looked up when the repo knows the name", async () => {
    io.list.mockResolvedValue("/somewhere-else");
    expect(await thrown("lessons", lessonName)).toBe(goes(lessonPath));
    expect(io.list).not.toHaveBeenCalled();
  });

  it("isn't looked up when a page has that name today", async () => {
    io.list.mockResolvedValue("/somewhere-else");
    io.lesson.mockResolvedValue({ canonicalPath: "/a-lesson" });
    io.course.mockResolvedValue({ canonicalPath: "/a-course" });
    io.show.mockResolvedValue({ canonicalPath: "/a-show" });
    io.content.mockResolvedValue({ canonicalPath: "/a-talk" });
    expect(await thrown("lessons", "a-lesson")).toBe(goes("/a-lesson"));
    expect(await thrown("courses", "a-course")).toBe(goes("/a-course"));
    expect(await thrown("podcasts", "a-show")).toBe(goes("/a-show"));
    await thrown("talks", "a-talk");
    expect(io.list).not.toHaveBeenCalled();
  });

  it("opens the player of the lesson, and nothing else, in somebody else's page", async () => {
    io.list.mockResolvedValue("/a-course/a-lesson");
    expect(await thrown("embed", "a-name-of-then")).toBe(NOT_FOUND);
    io.lesson.mockImplementation(async (slug: string) => (slug === "a-lesson" ? { slug } : null));
    expect(await thrown("embed", "a-name-of-then")).toBe(goes("/lessons/a-lesson/embed", 307));
    io.list.mockResolvedValue("/q/react");
    expect(await thrown("embed", "a-name-of-then")).toBe(NOT_FOUND);
    // A course, and a lesson that happens to have its name.
    io.list.mockResolvedValue("/courses/a-lesson");
    expect(await thrown("embed", "a-name-of-then")).toBe(NOT_FOUND);
  });
});
