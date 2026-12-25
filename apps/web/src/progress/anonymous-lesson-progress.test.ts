import { beforeEach, describe, expect, it, vi } from "vitest";

const COOKIE = "egghead-anonymous-completions-v1";
const state = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  user: undefined as { id: string } | undefined,
  beta: false,
  lessons: new Set<string>(),
  lookups: new Array<string>(),
  saved: new Array<{ userId: string; resourceIds: readonly string[]; source: string }>(),
  save: async () => {},
  evicted: new Array<string>(),
  logs: new Array<unknown>(),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === COOKIE ? { value: state.cookie } : undefined),
    set: (name: string, value: string) => {
      if (name === COOKIE) state.cookie = value;
    },
    delete: (name: string) => {
      if (name === COOKIE) state.cookie = undefined;
    },
  }),
}));
vi.mock("next/cache", () => ({ updateTag: (tag: string) => state.evicted.push(tag) }));
vi.mock("@coursebuilder/utils/logger", () => ({
  logger: { error: (_error: unknown, context: unknown) => state.logs.push(context) },
}));
vi.mock("../runtime", () => ({ isReadOnlyBeta: () => state.beta }));
vi.mock("../free-mode", () => ({ isEggheadFreeMode: () => false }));
vi.mock("../coursebuilder/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("../content/course", () => ({ getCourseBySlug: vi.fn() }));
vi.mock("./course-progress", () => ({ syncCourseProgressForUser: vi.fn() }));
vi.mock("../content/lesson", () => ({
  getLessonById: async (id: string) => {
    state.lookups.push(id);
    return state.lessons.has(id) ? { id } : null;
  },
}));
vi.mock("./resource-progress", () => ({
  completeResourceForUser: vi.fn(),
  uncompleteResourceForUser: vi.fn(),
  readCompletedResourceIdsForUser: async () => [],
  completeNewResourcesForUser: async (input: (typeof state.saved)[number]) => {
    await state.save();
    state.saved.push(input);
  },
}));

import { getLessonProgressSnapshot } from "../content/lesson-progress-read";
import {
  readAnonymousCompletedLessonIds,
  recordAnonymousLessonCompletion,
} from "./anonymous-lesson-progress";
import { saveLessonsWatchedSignedOut } from "./lesson-progress-action";

beforeEach(() => {
  state.cookie = JSON.stringify(["one", "two"]);
  state.user = { id: "member" };
  state.beta = false;
  state.lessons = new Set(["one", "two", "three", "four"]);
  for (const list of [state.lookups, state.saved, state.evicted, state.logs]) list.length = 0;
  state.save = async () => {};
});
const pending = async () => (await getLessonProgressSnapshot(["one"])).hasLessonsToSave;

describe("lessons watched signed out", () => {
  it("are saved to the signed-in member once, and then forgotten", async () => {
    expect(await pending()).toBe(true);
    await saveLessonsWatchedSignedOut();
    const claim = { userId: "member", source: "anonymous_cookie_claim" };
    expect(state.saved).toEqual([{ ...claim, resourceIds: ["one", "two"] }]);
    expect(state.evicted).toEqual(["lesson-progress:member"]);
    expect(state.cookie).toBeUndefined();
    expect(await pending()).toBe(false);
    await saveLessonsWatchedSignedOut();
    expect(state.saved).toHaveLength(1);
  });

  it("never go to a second member once the first has them", async () => {
    await saveLessonsWatchedSignedOut();
    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    await saveLessonsWatchedSignedOut();
    expect(state.saved.map(({ userId }) => userId)).toEqual(["member"]);
  });

  it("wait for the same member when saving fails, and never go to a second", async () => {
    state.save = async () => {
      throw new Error("write failed");
    };
    await expect(saveLessonsWatchedSignedOut()).resolves.toBeUndefined();
    expect(state.logs).toEqual([{ operation: "saveLessonsWatchedSignedOut" }]);
    expect(state.evicted).toEqual([]);
    state.save = async () => {};
    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    await saveLessonsWatchedSignedOut();
    expect(state.saved).toEqual([]);

    // Signed out, the browser still knows them, and adds to them.
    state.user = undefined;
    expect(await readAnonymousCompletedLessonIds()).toEqual(["one", "two"]);
    expect(await recordAnonymousLessonCompletion("three")).toEqual({ status: "recorded" });
    expect(await recordAnonymousLessonCompletion("four")).toEqual({ status: "limit_reached" });

    state.user = { id: "member" };
    expect(await pending()).toBe(true);
    await saveLessonsWatchedSignedOut();
    expect(state.saved).toMatchObject([{ userId: "member", resourceIds: ["one", "two", "three"] }]);
    expect(state.cookie).toBeUndefined();
  });

  it.each([
    ["signed out", () => (state.user = undefined)],
    ["on beta", () => (state.beta = true)],
  ])("are left alone %s", async (_when, arrange) => {
    arrange();
    expect(await pending()).toBe(false);
    await saveLessonsWatchedSignedOut();
    expect([state.lookups, state.saved]).toEqual([[], []]);
    expect(state.cookie).toBeDefined();
  });

  it.each([
    ["ids that are not lessons", JSON.stringify(["one", "junk"]), ["one", "junk"], ["one"]],
    ["only junk", JSON.stringify(["junk"]), ["junk"], []],
    [
      "thousands of ids",
      JSON.stringify(["one", "two", "three", "four", ...Array.from({ length: 5_000 }, String)]),
      ["one", "two", "three"],
      ["one", "two", "three"],
    ],
    ["the same id again", JSON.stringify(["one", "one"]), ["one"], ["one"]],
    ["an id too long to be one", JSON.stringify(["x".repeat(256)]), [], []],
    ["other types", JSON.stringify([1, null, { id: "one" }, ["one"], ""]), [], []],
    ["another shape", '{"0":"one"}', [], []],
    ["a member who is not one", '{"member":1,"lessonIds":["one"]}', [], []],
    ["a member and no lessons", '{"member":"member"}', [], []],
    ["broken JSON", '["one"', [], []],
  ])("ignore a cookie holding %s", async (_what, cookie, lookups, saved) => {
    state.cookie = cookie;
    await saveLessonsWatchedSignedOut();
    expect(state.lookups).toEqual(lookups);
    expect(state.saved.flatMap(({ resourceIds }) => resourceIds)).toEqual(saved);
    expect(state.logs).toEqual([]);
  });
});
