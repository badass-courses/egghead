import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { pageMetadata, StructuredData } from "../../src/content/page-head";
import { readPageHead } from "../../src/content/read-page-head";
import { finishedTags } from "./finished-tags";
import { GET } from "../../src/app/api/share/[[...path]]/route";
import { drawCard } from "../../src/content/share-card";
import { SHARE_PICTURE } from "../../src/content/share-picture";

const io = vi.hoisted(() => ({
  course: vi.fn(),
  lesson: vi.fn(),
  show: vi.fn(),
  resource: vi.fn(),
  workshop: vi.fn(),
}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn() }));
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: io.course,
  getCourseLesson: (course: { lessons: { slug: string }[] }, slug: string) =>
    course.lessons.find((l) => l.slug === slug),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonBySlug: io.lesson,
  getLessonById: io.lesson,
}));
vi.mock("../../src/content/podcast", () => ({
  getPodcastShowBySlug: io.show,
  getPodcastEpisode: vi.fn(),
}));
vi.mock("../../src/content/public-resource", () => ({ getPublicContentBySlug: io.resource }));
vi.mock("../../src/workshops/catalog", () => ({ getPublishedWorkshop: io.workshop }));
vi.mock("../../src/content/share-card", async (original) => ({
  drawCard: vi.fn((await original<typeof import("../../src/content/share-card")>()).drawCard),
}));
const get = (...path: string[]) =>
  GET(new Request("https://egghead.io/api/share/" + path.join("/") + "?title=Ignored"), {
    params: Promise.resolve({ path }),
  });
const lesson = {
  title: "Use `<State>` & __init__ " + "W".repeat(350),
  description: "Body",
  state: "published",
  instructors: [],
  unlisted: false,
  canonicalPath: "/lesson",
  videoPosterUrl: "https://image.mux.com/private",
  transcript: "words",
};
it("preserves a generic type in the page title, share title, structured data and drawing", async () => {
  const title = "Implement a NonNullish<T> Conditional Type";
  io.lesson.mockResolvedValue({ ...lesson, title });
  const page = await readPageHead("lesson");
  if (!page) throw new Error("Expected a lesson");
  const tags = await finishedTags({}, pageMetadata(page));
  const escaped = title.replace("<T>", "&lt;T&gt;");
  expect(tags["title"]).toBe(escaped + " | egghead");
  expect(tags["og:title"]).toBe(escaped);
  expect(tags["twitter:title"]).toBe(escaped);
  const script = renderToStaticMarkup(StructuredData({ page }));
  expect(script).toContain("NonNullish\\u003cT>");
  expect(script).not.toContain("<T>");

  const picture = await get("lesson");
  expect(picture.status).toBe(200);
  expect(drawCard).toHaveBeenLastCalledWith(title, "lesson", undefined);
  const withoutType = await drawCard(title.replace("<T>", ""), "lesson");
  expect(Buffer.from(await picture.arrayBuffer()).equals(Buffer.from(withoutType))).toBe(false);
}, 15000);

it("draws a cached PNG from the page, including the right course, with no media or caller text", async () => {
  io.lesson.mockResolvedValue(lesson);
  io.course.mockResolvedValueOnce({
    title: "Course",
    canonicalPath: "/course",
    lessons: [{ id: "1", slug: "lesson", canonicalPath: "/course/lesson" }],
  });
  const response = await get("course", "lesson");
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=3600");
  expect(vi.mocked(drawCard).mock.lastCall).toEqual([lesson.title, "lesson", "Course"]);
  const png = new DataView(await response.arrayBuffer());
  expect(png.getUint32(0)).toBe(0x89504e47);
  expect([png.getUint32(16), png.getUint32(20)]).toEqual([1200, 630]);
}, 15000);

/** What a page of the lesson in two courses gives to whoever shares it. */
const sharedFrom = async (course: string) => {
  const page = await readPageHead(course, "in-two");
  if (!page) throw new Error("Expected a lesson");
  const tags = await finishedTags({}, pageMetadata(page));
  return [tags["og:image"], tags["twitter:image"], tags["og:url"]];
};
it("shares one picture for a lesson in two courses, and that address draws it", async () => {
  io.lesson.mockResolvedValue({ ...lesson, title: "In two", canonicalPath: "/home/in-two" });
  io.course.mockImplementation(async (slug: string) => ({
    title: slug === "home" ? "Home course" : "Second course",
    canonicalPath: `/${slug}`,
    lessons: [{ id: "1", slug: "in-two", canonicalPath: `/${slug}/in-two` }],
  }));
  try {
    const shared = "https://egghead.io/api/share/home/in-two";
    const both = [shared, shared, "https://egghead.io/home/in-two"];
    expect(await sharedFrom("second")).toEqual(both);
    expect(await sharedFrom("home")).toEqual(both);

    const response = await get("home", "in-two");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(drawCard).toHaveBeenLastCalledWith("In two", "lesson", "Home course");
    // Links that were shared with the other course's picture keep theirs.
    expect((await get("second", "in-two")).status).toBe(200);
    expect(drawCard).toHaveBeenLastCalledWith("In two", "lesson", "Second course");
  } finally {
    io.course.mockReset();
  }
}, 15000);

it.each([
  { path: [], title: "Learn web development from expert developers" },
  { path: ["q"], title: "Search egghead" },
])("uses a fixed title for $title", async ({ path, title }) => {
  vi.mocked(drawCard).mockResolvedValueOnce(new ArrayBuffer(1));
  expect((await get(...path)).status).toBe(200);
  expect(drawCard).toHaveBeenLastCalledWith(title, "egghead.io");
});

it("a query gives drawCard the same cache key as the plain address", async () => {
  io.lesson.mockResolvedValue(lesson);
  const draw = vi.mocked(drawCard);
  draw
    .mockClear()
    .mockResolvedValueOnce(new ArrayBuffer(1))
    .mockResolvedValueOnce(new ArrayBuffer(1));
  const page = { params: Promise.resolve({ path: ["lesson"] }) };
  await GET(new Request("https://egghead.io/api/share/lesson"), page);
  await GET(new Request("https://egghead.io/api/share/lesson?x=1"), page);
  // Next keys "use cache" on the function and its arguments. Vitest sees those
  // arguments before Next compiles the cache wrapper.
  expect(draw.mock.calls).toEqual([
    [lesson.title, "lesson", undefined],
    [lesson.title, "lesson", undefined],
  ]);
});

it("only draws a workshop while it is published", async () => {
  io.workshop.mockResolvedValueOnce({ fields: { title: "Build a component" } });
  vi.mocked(drawCard).mockResolvedValueOnce(new ArrayBuffer(1));
  expect((await get("workshops", "sample")).status).toBe(200);
  expect(drawCard).toHaveBeenLastCalledWith("Build a component", "workshop");
  expect((await get("workshops", "sample")).status).toBe(404);
});

it("has no card for missing pages, unlisted titles or a lesson under the wrong course", async () => {
  vi.mocked(drawCard).mockClear();
  io.lesson.mockResolvedValue(null);
  const missing = await get("missing");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("Cache-Control")).toBe("no-store");
  expect((await get("workshops", "missing")).status).toBe(404);
  io.lesson.mockResolvedValue({ ...lesson, unlisted: true });
  expect((await get("lesson")).status).toBe(404);
  io.lesson.mockResolvedValue(null);
  io.resource.mockClear().mockResolvedValueOnce({
    ...lesson,
    family: "article",
    people: [],
    visibilityState: "unlisted",
  });
  expect((await get("lesson")).status).toBe(404);
  expect(io.resource).toHaveBeenCalledOnce();
  io.lesson.mockResolvedValue(lesson);
  io.course.mockResolvedValueOnce({ title: "Other", lessons: [] });
  expect((await get("other", "lesson")).status).toBe(404);
  io.course.mockResolvedValueOnce({
    title: "Hidden",
    unlisted: true,
    lessons: [{ id: "1", slug: "lesson", canonicalPath: "/course/lesson" }],
  });
  expect((await get("course", "lesson")).status).toBe(404);
  expect(drawCard).not.toHaveBeenCalled();
});
it("falls back to the logo if rendering fails", async () => {
  io.lesson.mockResolvedValue(lesson);
  vi.mocked(drawCard).mockRejectedValueOnce(new Error("drawing failed"));
  const redirect = await get("lesson");
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("Location")).toBe(SHARE_PICTURE.url);
  expect(redirect.headers.get("Cache-Control")).toBe("no-store");
});
