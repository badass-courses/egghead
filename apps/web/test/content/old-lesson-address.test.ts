import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  lesson: vi.fn(),
  show: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(),
  life: vi.fn(),
  tag: vi.fn(),
}));
vi.mock("next/cache", () => ({ cacheLife: io.life, cacheTag: io.tag }));
vi.mock("../../src/content/lesson", () => ({
  getLessonBySlug: io.lesson,
  getLessonStaticParams: vi.fn(),
}));
vi.mock("../../src/content/podcast", async (original) => ({
  ...(await original<typeof import("../../src/content/podcast")>()),
  getPodcastShowBySlug: io.show,
}));
vi.mock("../../src/db/local-docker", () => ({ createLocalMysqlConnection: io.connect }));

import LessonPage from "../../src/app/lessons/[slug]/page";

const open = (slug: string) => LessonPage({ params: Promise.resolve({ slug }) });
const goes = (path: string) => `NEXT_REDIRECT;replace;${path};308;`;
const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
const thrown = async (slug: string) => {
  try {
    await open(slug);
  } catch (error) {
    if (error instanceof Error && "digest" in error) return error.digest;
    throw error;
  }
  throw new Error("Expected a redirect or a 404");
};

beforeEach(() => {
  io.lesson.mockResolvedValue(null);
  io.show.mockImplementation((show: string) =>
    Promise.resolve(
      show === "a-show"
        ? { episodes: [{ slug: "other~ab1cd", canonicalPath: "/a-show/other~ab1cd" }] }
        : null,
    ),
  );
  io.query.mockResolvedValue([[{ Field: "slug" }]]);
  io.execute.mockResolvedValue([[]]);
  io.connect.mockResolvedValue({ execute: io.execute, query: io.query, end: io.end });
});
afterEach(() => {
  vi.clearAllMocks();
});

it("leaves a lesson's redirect alone, and looks for nothing else", async () => {
  io.lesson.mockResolvedValue({ canonicalPath: "/some-course/some-lesson" });
  expect(await thrown("some-lesson")).toBe(goes("/some-course/some-lesson"));
  expect(io.connect).not.toHaveBeenCalled();
});

it.each([
  ["an article", { family: "article" }, "/other~ab1cd"],
  ["a talk", { family: "talk" }, "/other~ab1cd"],
  // As on /<slug>: only a podcast lives under its show.
  ["an article with a show", { family: "article", showSlug: "a-show" }, "/other~ab1cd"],
  ["a course", { family: "course" }, "/other~ab1cd"],
  ["a podcast of its own", { family: "podcast" }, "/other~ab1cd"],
  ["an episode of a show", { family: "podcast", showSlug: "a-show" }, "/a-show/other~ab1cd"],
  ["a show", { family: "podcast", showSlug: "other~ab1cd", kind: "podcast-show" }, "/other~ab1cd"],
])("sends %s to its own address", async (_, row, path) => {
  io.execute.mockResolvedValue([[{ slug: "other~ab1cd", showSlug: null, kind: null, ...row }]]);
  // As a browser sends it, and in other capitals: the address is the one we keep.
  expect(await thrown("Other%7Eab1cd")).toBe(goes(path));
  expect(io.execute.mock.calls[0]?.[1]).toContain("Other~ab1cd");
  expect(io.life.mock.calls).toEqual([["hours"]]);
  expect(io.end).toHaveBeenCalledOnce();
});

it.each([
  ["whose show isn't public", { slug: "other~ab1cd", showSlug: "a-hidden-show" }],
  ["its show doesn't list", { slug: "unlisted~ab1cd", showSlug: "a-show" }],
])("answers an episode %s with a 404, not with a redirect to one", async (_, row) => {
  io.execute.mockResolvedValue([[{ family: "podcast", kind: "podcast-episode", ...row }]]);
  expect(await thrown(row.slug)).toBe(NOT_FOUND);
});

// One for the pages, and one for the list of old addresses.
it("answers an unknown slug with a 404 after two queries, and keeps that for minutes", async () => {
  expect(await thrown("nothing-here")).toBe(NOT_FOUND);
  expect(io.execute).toHaveBeenCalledTimes(2);
  expect(io.life.mock.calls).toEqual([["minutes"], [{ stale: 60, revalidate: 60, expire: 300 }]]);
  // The tags are shared. One per slug would let a bot add as many as it likes.
  expect(new Set(io.tag.mock.calls.flat())).toEqual(
    new Set(["egghead-content", "egghead-public-content"]),
  );
  expect(io.end).toHaveBeenCalledTimes(2);
});

it.each(["a".repeat(161), "a%2Fb"])("doesn't ask the database about %s", async (slug) => {
  expect(await thrown(slug)).toBe(NOT_FOUND);
  expect(io.connect).not.toHaveBeenCalled();
});

it("closes the connection when the query fails", async () => {
  io.execute.mockRejectedValue(new Error("made up"));
  await expect(open("other")).rejects.toThrow("made up");
  expect(io.end).toHaveBeenCalledOnce();
});
