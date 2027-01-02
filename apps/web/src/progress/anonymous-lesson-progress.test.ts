import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COOKIE = "egghead-anonymous-completions-v1";
type Saved = {
  userId: string;
  resources: ReadonlyArray<{ resourceId: string; finishedAt: Date }>;
  source: string;
};
const state = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  user: undefined as { id: string } | undefined,
  /** The browser never gets the answer, so its cookie stays as it was. */
  answerLost: false,
  lessons: new Map<string, string | null>(),
  lessonLookup: async () => {},
  lookups: new Array<string>(),
  saved: new Array<Saved>(),
  save: async () => {},
  courses: new Array<object>(),
  finishCourse: async () => {},
  evicted: new Array<string>(),
  logs: new Array<unknown>(),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === COOKIE ? { value: state.cookie } : undefined),
    set: (name: string, value: string) => {
      if (name === COOKIE && !state.answerLost) state.cookie = value;
    },
    delete: (name: string) => {
      if (name === COOKIE && !state.answerLost) state.cookie = undefined;
    },
  }),
}));
vi.mock("next/cache", () => ({
  io: async () => undefined,
  updateTag: (tag: string) => state.evicted.push(tag),
}));
vi.mock("@coursebuilder/utils/logger", () => ({
  logger: { error: (_error: unknown, context: unknown) => state.logs.push(context) },
}));
vi.mock("../free-mode", () => ({ isEggheadFreeMode: () => false }));
vi.mock("../coursebuilder/current-user", () => ({
  getCurrentUser: async () => state.user,
  getCurrentUserWithAccess: async () =>
    state.user && {
      userId: state.user.id,
      accountKey: "synthetic-key",
      displayName: "Learner",
      hasProSubscription: false,
    },
}));
vi.mock("../content/course", () => ({
  getCourseBySlug: async (slug: string) =>
    slug === "gone" ? null : { id: `id-of-${slug}`, lessons: [{ id: "one" }, { id: "three" }] },
}));
vi.mock("./course-progress", () => ({
  syncCourseProgressForUser: vi.fn(),
  completeCourseIfFinished: async (input: object) => {
    await state.finishCourse();
    state.courses.push(input);
  },
}));
vi.mock("../content/lesson", () => ({
  getLessonById: async (id: string) => {
    state.lookups.push(id);
    await state.lessonLookup();
    const parentCourseSlug = state.lessons.get(id);
    return parentCourseSlug === undefined ? null : { id, parentCourseSlug };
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

import { GET, POST } from "../app/api/nav-account/route";
import { isLoginOnlyCanary } from "../coursebuilder/login-only-canary";
import { getLessonProgressSnapshot } from "../content/lesson-progress-read";
import {
  readAnonymousCompletedLessonIds,
  recordAnonymousLessonCompletion,
} from "./anonymous-lesson-progress";
import { saveLessonsWatchedSignedOut, setLessonCompletion } from "./lesson-progress-action";

const NOW = Date.parse("2026-12-31T10:00:00.123Z");
const DAY = 86_400_000;
const savedIds = () =>
  state.saved.map(({ resources }) => resources.map(({ resourceId }) => resourceId));
const savedTimes = () =>
  state.saved.flatMap(({ resources }) =>
    resources.map(({ resourceId, finishedAt }) => [resourceId, finishedAt.getTime() - NOW]),
  );

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  state.cookie = JSON.stringify(["one", "two"]);
  state.user = { id: "member" };
  state.answerLost = false;
  state.lessons = new Map(["one", "two", "three", "four"].map((id) => [id, null]));
  for (const list of [state.lookups, state.saved, state.evicted, state.logs, state.courses])
    list.length = 0;
  state.save = async () => {};
  state.finishCourse = async () => {};
  state.lessonLookup = async () => {};
  live();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
/** How the live site runs: production, with sign-in for existing members only. */
const live = () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", "1");
  vi.stubEnv("VERCEL", "1");
};
/** What a page does: call, and call again if asked to. */
const openLesson = async () => {
  const { callAgain } = await saveLessonsWatchedSignedOut();
  if (callAgain) await saveLessonsWatchedSignedOut();
};
const savedTo = () => state.saved.map(({ userId }) => userId);
const lost = async (act: () => Promise<unknown>) => {
  state.answerLost = true;
  await act();
  state.answerLost = false;
};
const pending = async () => (await getLessonProgressSnapshot(["one"])).hasLessonsToSave;

describe("lessons watched signed out", () => {
  it("are saved to the signed-in member once, and then forgotten", async () => {
    expect(isLoginOnlyCanary()).toBe(true);
    expect(await pending()).toBe(true);
    expect(await saveLessonsWatchedSignedOut()).toEqual({ callAgain: true });
    expect([state.saved, state.lookups, state.evicted]).toEqual([[], [], []]);
    expect(await pending()).toBe(true);
    expect(await saveLessonsWatchedSignedOut()).toEqual({ callAgain: false });
    const claim = { userId: "member", source: "anonymous_cookie_claim" };
    const finishedAt = new Date(NOW);
    expect(state.saved).toEqual([
      {
        ...claim,
        resources: [
          { resourceId: "one", finishedAt },
          { resourceId: "two", finishedAt },
        ],
      },
    ]);
    expect(state.evicted).toEqual(["lesson-progress:member"]);
    expect(state.cookie).toBeUndefined();
    expect(await pending()).toBe(false);
    expect(await saveLessonsWatchedSignedOut()).toEqual({ callAgain: false });
    expect(state.saved).toHaveLength(1);
  });

  it("never go to a second member once the first has them", async () => {
    await openLesson();
    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    await openLesson();
    expect(savedTo()).toEqual(["member"]);
  });

  it("never go to a second member when the answer to the save is lost", async () => {
    await saveLessonsWatchedSignedOut();
    await lost(saveLessonsWatchedSignedOut);
    expect(savedTo()).toEqual(["member"]);

    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    await openLesson();
    expect(savedTo()).toEqual(["member"]);

    // The member's next page saves the same lessons again, which adds nothing.
    state.user = { id: "member" };
    await openLesson();
    expect(savedTo()).toEqual(["member", "member"]);
    expect(state.cookie).toBeUndefined();
  });

  it("are not saved to anyone when the first answer is lost", async () => {
    await lost(saveLessonsWatchedSignedOut);
    expect(state.saved).toEqual([]);
    // Nobody has them yet, so whoever opens a lesson next does.
    state.user = { id: "second" };
    await openLesson();
    expect(savedTo()).toEqual(["second"]);
  });

  it("are kept when the database can't say whether a lesson is real", async () => {
    state.lessonLookup = async () => {
      throw new Error("no connection");
    };
    await openLesson();
    expect([state.saved, state.logs.length]).toEqual([[], 1]);
    state.lessonLookup = async () => {};
    await openLesson();
    expect([savedTo(), savedIds()]).toEqual([["member"], [["one", "two"]]]);
  });

  it("finish the courses they belong to, each once", async () => {
    state.lessons = new Map([
      ["one", "react"],
      ["two", "gone"],
      ["three", "react"],
    ]);
    state.cookie = JSON.stringify(["one", "two", "three", "junk"]);
    await openLesson();
    expect(state.courses).toEqual([
      { userId: "member", courseId: "id-of-react", lessonIds: ["one", "three"] },
    ]);
    // A course that is gone is no reason to keep trying.
    expect([state.logs, state.cookie]).toEqual([[], undefined]);
  });

  it("show their ticks even when finishing the course fails, and it is tried again", async () => {
    state.lessons.set("one", "react");
    state.finishCourse = async () => {
      throw new Error("write failed");
    };
    await openLesson();
    expect(savedTo()).toEqual(["member"]);
    expect(state.evicted).toEqual(["lesson-progress:member"]);
    expect([state.courses, state.logs.length]).toEqual([[], 1]);

    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    state.user = { id: "member" };
    state.finishCourse = async () => {};
    await openLesson();
    expect(state.courses).toHaveLength(1);
    expect(state.cookie).toBeUndefined();
  });

  it("wait for the same member when saving fails, and never go to a second", async () => {
    state.save = async () => {
      throw new Error("write failed");
    };
    await openLesson();
    expect(state.logs).toEqual([{ operation: "saveLessonsWatchedSignedOut" }]);
    expect(state.evicted).toEqual([]);
    state.save = async () => {};
    state.user = { id: "second" };
    expect(await pending()).toBe(false);
    await openLesson();
    expect(state.saved).toEqual([]);

    // Signed out, the browser still knows them, and adds to them.
    state.user = undefined;
    expect(await readAnonymousCompletedLessonIds()).toEqual(["one", "two"]);
    expect(await recordAnonymousLessonCompletion("three")).toEqual({ status: "recorded" });
    expect(
      await setLessonCompletion({
        resourceId: "four",
        completed: true,
        source: "lesson_player_ended",
      }),
    ).toMatchObject({ status: "anonymous_saved" });
    expect(await readAnonymousCompletedLessonIds()).toEqual(["one", "two", "three", "four"]);
    expect(await recordAnonymousLessonCompletion("five")).toEqual({ status: "limit_reached" });

    state.user = { id: "member" };
    expect(await pending()).toBe(true);
    await openLesson();
    expect([savedTo(), savedIds()]).toEqual([["member"], [["one", "two", "three", "four"]]]);
    expect(state.cookie).toBeUndefined();
  });

  it.each([
    ["signed out", () => (state.user = undefined)],
    ["on beta", () => vi.stubEnv("EGGHEAD_RUNTIME", "beta")],
  ])("are left alone %s", async (_when, arrange) => {
    arrange();
    expect(await pending()).toBe(false);
    await openLesson();
    expect([state.lookups, state.saved]).toEqual([[], []]);
    expect(state.cookie).toBeDefined();
  });

  it.each([
    ["ids that are not lessons", JSON.stringify(["one", "junk"]), ["one", "junk"], ["one"]],
    ["only junk", JSON.stringify(["junk"]), ["junk"], []],
    [
      "thousands of ids",
      JSON.stringify(["one", "two", "three", "four", ...Array.from({ length: 5_000 }, String)]),
      ["one", "two", "three", "four"],
      ["one", "two", "three", "four"],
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
    await openLesson();
    expect(state.lookups).toEqual(lookups);
    expect(savedIds().flat()).toEqual(saved);
    expect(state.logs).toEqual([]);
  });
});

describe("when a lesson was finished signed out", () => {
  it("is kept until it is saved, however often the cookie is written", async () => {
    state.cookie = undefined;
    state.user = undefined;
    vi.setSystemTime(NOW - 3 * DAY);
    await recordAnonymousLessonCompletion("one");
    vi.setSystemTime(NOW - 2 * DAY);
    await recordAnonymousLessonCompletion("two");
    // Watching it again changes nothing.
    await recordAnonymousLessonCompletion("one");
    expect(await readAnonymousCompletedLessonIds()).toEqual(["one", "two"]);

    vi.setSystemTime(NOW);
    state.user = { id: "member" };
    await saveLessonsWatchedSignedOut();
    // Another one finished signed out between the two calls.
    await recordAnonymousLessonCompletion("three");
    await saveLessonsWatchedSignedOut();
    expect(savedTimes()).toEqual([
      ["one", -3 * DAY],
      ["two", -2 * DAY],
      ["three", 0],
    ]);
  });

  it("can be read by code that only knows ids, so a way back loses no lesson", async () => {
    state.cookie = undefined;
    await recordAnonymousLessonCompletion("one");
    await recordAnonymousLessonCompletion("two");
    expect(JSON.parse(state.cookie ?? "")).toEqual(["one", NOW, "two", NOW]);
    await saveLessonsWatchedSignedOut();
    expect(JSON.parse(state.cookie ?? "")).toEqual({
      member: "member",
      lessonIds: ["one", NOW, "two", NOW],
    });
  });

  it.each([
    ["in the future", `["one",${NOW + DAY}]`, 0],
    ["just within the 15 days", `["one",${NOW - 15 * DAY + 1}]`, -15 * DAY + 1],
    ["older than the 15 days", `["one",${NOW - 40 * DAY}]`, -15 * DAY],
    ["before 1970", `["one",-5]`, -15 * DAY],
    ["too big to be a number", `["one",1e999]`, 0],
    ["missing, as in an older cookie", `["one"]`, 0],
    ["missing, with a member", `{"member":"member","lessonIds":["one"]}`, 0],
    ["not a number", `["one",null]`, 0],
    ["a list", `["one",[${NOW - DAY}]]`, 0],
    ["given twice, so the first counts", `["one",${NOW - DAY},"one",${NOW - 2 * DAY}]`, -DAY],
  ])("counts within reason when it is %s", async (_what, cookie, expected) => {
    state.cookie = cookie;
    await openLesson();
    expect(savedTimes()).toEqual([["one", expected]]);
  });

  it("belongs to the id before it, and the limit counts lessons only", async () => {
    state.cookie = JSON.stringify([5, "one", "two", NOW - DAY, 7, "three", NOW, "four", 1, "five"]);
    await openLesson();
    expect(savedTimes()).toEqual([
      ["one", 0],
      ["two", -DAY],
      ["three", 0],
      ["four", -15 * DAY],
    ]);
  });
});

const claim = (site = "same-origin") =>
  POST(
    new Request("https://egghead.io/api/nav-account", {
      method: "POST",
      headers: { "Sec-Fetch-Site": site, "X-Egghead-Claim-Lessons": "1" },
    }),
  );

describe("sign-in away from a lesson", () => {
  it("claims all four on the signed-in account and only clears the cookie after saving", async () => {
    const ids = ["one", "two", "three", "four"];
    state.cookie = JSON.stringify(ids);
    const account = await GET();
    expect(account.headers.get("X-Egghead-Claim-Lessons")).toBe("1");
    expect(await account.json()).toEqual({
      displayName: "Learner",
      hasProSubscription: false,
      accountKey: "synthetic-key",
    });
    expect((await claim()).status).toBe(202);
    expect(state.saved).toEqual([]);
    state.save = async () => {
      throw new Error("offline");
    };
    await expect(claim()).rejects.toThrow("offline");
    expect(await readAnonymousCompletedLessonIds()).toEqual(ids);
    state.save = async () => {};
    expect((await claim()).status).toBe(204);
    expect(state.saved).toMatchObject([{ userId: "member", source: "anonymous_cookie_claim" }]);
    expect(savedIds()).toEqual([ids]);
    expect(state.cookie).toBeUndefined();
    expect((await GET()).headers.has("X-Egghead-Claim-Lessons")).toBe(false);
  });

  it("refuses foreign requests, signed-out requests and beta writes", async () => {
    expect((await claim("cross-site")).status).toBe(403);
    state.user = undefined;
    expect((await claim()).status).toBe(401);
    state.user = { id: "member" };
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    expect((await claim()).status).toBe(403);
    expect(state.cookie).toBe(JSON.stringify(["one", "two"]));
    expect(state.saved).toEqual([]);
  });
});
