// MySQL 8.4. Runs after the listing suite in `pnpm listing:mysql-test`, on the
// same disposable database with the live schema. It removes its rows at the end.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getLessonById } from "../../src/content/lesson";
import {
  getPrivateAccountProfile,
  getPrivateLearningProgress,
  getPublicLearnerProfile,
} from "../../src/profile/data";
import { sharedProfilePath } from "../../src/profile/share-link";

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
const member = "profile_completions_member";
const now = new Date("2026-03-10T12:00:00Z");

// One completion a row, in the order of the day it was finished, newest first.
const completions = [
  { id: "published", type: "lesson", fields: {}, day: "2026-03-10", shown: true },
  { id: "retired", type: "lesson", fields: { state: "retired" }, day: "2026-03-09", shown: true },
  {
    id: "retired-post",
    type: "post",
    fields: { postType: "lesson", state: "Retired" },
    day: "2026-03-08",
    shown: true,
  },
  { id: "draft", type: "lesson", fields: { state: "draft" }, day: "2026-03-07", shown: false },
  { id: "no-state", type: "lesson", fields: { state: undefined }, day: "2026-03-06", shown: true },
  { id: "course", type: "course", fields: {}, day: "2026-03-05", shown: true },
  // The only one of its month.
  {
    id: "retired-earlier",
    type: "lesson",
    fields: { state: "retired" },
    day: "2026-02-01",
    shown: true,
  },
  {
    id: "private",
    type: "lesson",
    fields: { visibility: "private" },
    day: "2025-12-01",
    shown: false,
  },
  {
    id: "retired-private",
    type: "lesson",
    fields: { state: "retired", visibility: "private" },
    day: "2025-11-01",
    shown: false,
  },
  {
    id: "retired-hidden",
    type: "lesson",
    fields: { state: "retired", visibilityState: "unpublished" },
    day: "2025-10-01",
    shown: false,
  },
  {
    id: "retired-deleted",
    type: "lesson",
    fields: { state: "retired" },
    day: "2025-09-01",
    shown: false,
  },
  // In no list, but the member did finish it.
  {
    id: "unlisted",
    type: "lesson",
    fields: { visibility: "unlisted" },
    day: "2025-08-02",
    shown: true,
  },
  // Only a lesson keeps its page when it retires.
  {
    id: "retired-course",
    type: "course",
    fields: { state: "retired" },
    day: "2025-07-01",
    shown: false,
  },
  {
    id: "retired-article",
    type: "post",
    fields: { postType: "article", state: "retired" },
    day: "2025-06-01",
    shown: false,
  },
] as const;

const contentId = (id: string) => `profile_completions_${id}`;
const lessonRows = completions.filter(
  ({ type, fields }) => type === "lesson" || ("postType" in fields && fields.postType === "lesson"),
);
const shownLessons = lessonRows.filter(({ shown }) => shown).map(({ id }) => contentId(id));
const shownAll = completions.filter(({ shown }) => shown).map(({ id }) => contentId(id));

function readProgress(query: { completionFamily?: "course" | "lesson"; search?: string } = {}) {
  return getPrivateLearningProgress({
    actorUserId: member,
    profileUserId: member,
    query: { ...query, order: "newest", page: 1 },
  });
}

describe.skipIf(!testUrl)("completed lessons on the profile", () => {
  let db: mysql.Connection;

  beforeAll(async () => {
    const url = new URL(testUrl ?? "");
    if (
      url.protocol !== "mysql:" ||
      url.hostname !== "127.0.0.1" ||
      !/^\/[a-zA-Z0-9_]+_test$/.test(url.pathname) ||
      url.search
    ) {
      throw new Error("Expected a disposable loopback MySQL test database");
    }
    vi.stubEnv("DATABASE_URL", url.href);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    db = await mysql.createConnection(url.href);
    const [existing] = await db.query<RowDataPacket[]>("SELECT 1 FROM egghead_User LIMIT 1");
    expect(existing).toHaveLength(0);
    await db.query("INSERT INTO egghead_User (id, name, email) VALUES (?, 'Fixture', ?)", [
      member,
      "profile-completions@example.invalid",
    ]);
    await db.query(
      "INSERT INTO egghead_ContentResource (id, type, createdById, fields, deletedAt) VALUES ?",
      [
        completions.map(({ id, type, fields }) => [
          contentId(id),
          type,
          member,
          JSON.stringify({
            slug: contentId(id),
            title: `Title of ${id}`,
            state: "published",
            ...fields,
          }),
          id === "retired-deleted" ? now : null,
        ]),
      ],
    );
    await db.query(
      "INSERT INTO egghead_ResourceProgress (userId, resourceId, completedAt) VALUES ?",
      [completions.map(({ id, day }) => [member, contentId(id), `${day} 12:00:00`])],
    );
  }, 30_000);

  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (!db) return;
    await db.query("DELETE FROM egghead_ResourceProgress WHERE userId = ?", [member]);
    await db.query("DELETE FROM egghead_ContentResource WHERE createdById = ?", [member]);
    await db.query("DELETE FROM egghead_User WHERE id = ?", [member]);
    await db.end();
  });

  it("shows exactly the lessons whose page still opens", async () => {
    const pages = await Promise.all(lessonRows.map(({ id }) => getLessonById(contentId(id))));
    const open = lessonRows.filter((_, index) => pages[index]).map(({ id }) => contentId(id));
    expect(open).toEqual(shownLessons);

    const lessons = await readProgress({ completionFamily: "lesson" });
    expect(lessons.completions.map(({ resourceId }) => resourceId)).toEqual(open);
  });

  it("counts and lists them on the member's own profile", async () => {
    const profile = await getPrivateAccountProfile({
      actorUserId: member,
      profileUserId: member,
      requestCountry: null,
      emailAuthConfigured: true,
    });
    expect(profile?.learning).toMatchObject({ lessonCount: shownLessons.length, courseCount: 1 });
    // The six newest.
    expect(profile?.learning.recentlyCompleted.map(({ resourceId }) => resourceId)).toEqual(
      shownAll.slice(0, 6),
    );
    expect(profile?.learning.recentlyCompleted[1]).toMatchObject({
      title: "Title of retired",
      href: `/${contentId("retired")}`,
    });
  });

  it("counts them in the full progress, its months and the current streak", async () => {
    const progress = await readProgress();
    expect(progress.completions.map(({ resourceId }) => resourceId)).toEqual(shownAll);
    expect(progress).toMatchObject({
      lessonCount: shownLessons.length,
      courseCount: 1,
      totalCount: shownAll.length,
      // March and February 2026, and the unlisted lesson's August.
      activeMonthCount: 3,
      // Two retired days count, and the draft's day ends it.
      currentStreakDays: 3,
    });
  });

  it("finds a retired title by search, and never a hidden one", async () => {
    const [retired, draft, everything] = await Promise.all([
      readProgress({ search: "Title of retired" }),
      readProgress({ search: "Title of draft" }),
      readProgress({ search: "Title of" }),
    ]);
    expect(retired.completions.map(({ title }) => title)).toEqual([
      "Title of retired",
      "Title of retired-post",
      "Title of retired-earlier",
    ]);
    expect(draft).toMatchObject({ completions: [], totalCount: 0 });
    expect(everything.totalCount).toBe(shownAll.length);
  });

  it("shows the public profile the same lessons and counts", async () => {
    vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", "a1".repeat(32));
    const token = sharedProfilePath(member)?.replace("/profile/share/", "") ?? "";
    const [profile, unmarked] = await Promise.all([
      getPublicLearnerProfile(token),
      getPublicLearnerProfile(member),
    ]);
    vi.unstubAllEnvs();
    expect(unmarked).toBeNull();
    expect(profile?.learning).toMatchObject({
      lessonCount: shownLessons.length,
      courseCount: 1,
      activeMonthCount: 3,
    });
    expect(
      profile?.learning.history.flatMap((month) =>
        month.completions.map(({ resourceId }) => resourceId),
      ),
    ).toEqual(shownAll);
  });
});
