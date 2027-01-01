import { courseRecords } from "../../src/app/team/course-records";
import { expect, it } from "vitest";
import { reportingWindow, summarizeActivity } from "../../src/app/team/activity";

const period = reportingWindow(Date.parse("2026-08-27T13:45:00Z"));
const { current, start, end } = period;
const week = 7 * 86400000;
const seats = ["a", "b", "c", "d"].map((userId) => ({ userId, joinedAt: new Date(start) }));
function lesson(userId: string, completedMs: number, topic: string | null = "React") {
  return { userId, completedMs, topic };
}

it("compares complete UTC weeks for current members and excludes today", () => {
  expect(start).toBe(Date.parse("2026-07-02T00:00:00Z"));
  expect(current).toBe(Date.parse("2026-07-30T00:00:00Z"));
  const report = summarizeActivity(
    seats,
    [
      lesson("a", start),
      lesson("a", current),
      lesson("a", current + 1),
      lesson("a", current + week),
      lesson("b", end - 1, null),
      lesson("c", current - 1),
      lesson("d", end),
      lesson("d", start - 1),
      lesson("removed", current),
    ],
    period,
  );
  expect(report.comparable).toBe(true);
  expect(report.counts).toEqual({
    assigned: 4,
    current: 2,
    previous: 2,
    lessons: 4,
    repeat: 1,
    gained: 1,
    lost: 1,
    both: 1,
    neither: 1,
  });
  expect(report.topics).toEqual([
    { name: "React", weekly: [1, 1, 0, 0], total: 1, repeat: 1, frequency: [0, 1, 0, 0] },
  ]);
});

it("excludes activity before the current seat and avoids comparing partial membership periods", () => {
  const member = { userId: "new", joinedAt: new Date(current + week) };
  const report = summarizeActivity(
    [member],
    [lesson("new", current), lesson("new", current + week, "Next.js")],
    period,
  );
  expect(report.comparable).toBe(false);
  expect(report.counts.lessons).toBe(1);
  expect(report.topics.map((t) => t.name)).toEqual(["Next.js"]);
});

it("counts overlap across the two leading topics and reports no individual history", () => {
  const report = summarizeActivity(
    seats,
    [
      lesson("a", current),
      lesson("a", current, "Next.js"),
      lesson("a", current, "GenAI"),
      lesson("b", current),
      lesson("c", current, "Next.js"),
    ],
    period,
  );
  expect(report.shared).toBe(1);
  expect(report.breadth).toBe(1);
  expect(report.topics.map((topic) => topic.total)).toEqual([2, 2, 1]);
  expect(JSON.stringify(report)).not.toContain("userId");
});

it("counts distinct current lessons since joining without inferring proof from lesson counts", () => {
  const event = { userId: "a", courseId: "c", title: "Types", lessonId: "l", ms: start };
  const currentLesson = {
    courseId: "c",
    id: "l",
    position: 1,
    fields: { slug: "first", state: "published" },
  };
  const result = courseRecords(
    seats,
    [
      event,
      event,
      { ...event, lessonId: "removed" },
      { ...event, lessonId: null, ms: start - 1 },
      { ...event, userId: "former", lessonId: null },
    ],
    [currentLesson, { ...currentLesson, id: "old", fields: { slug: "first", state: "retired" } }],
  );
  expect(result.lessonIds).toEqual(["l"]);
  expect(result.records).toEqual([
    {
      userId: "a",
      courseId: "c",
      title: "Types",
      finished: 1,
      total: 1,
      latest: start,
      completed: null,
    },
  ]);
});

it("uses the recorded completion date even when the curriculum has changed", () => {
  const event = { userId: "a", courseId: "c", title: "Types", lessonId: null, ms: start };
  expect(courseRecords(seats, [event], []).records).toMatchObject([
    { completed: start, latest: start, finished: 0, total: 0 },
  ]);
});

it("keeps later lessons in recent activity without redating the certificate", () => {
  const course = { userId: "a", courseId: "c", title: "Types", lessonId: null, ms: start };
  const later = { ...course, lessonId: "l", ms: current };
  const curriculum = [{ courseId: "c", id: "l", position: 1, fields: { slug: "new" } }];
  expect(courseRecords(seats, [later, course], curriculum).records).toMatchObject([
    { completed: start, latest: current, finished: 1, total: 1 },
  ]);
});

it("limits course log exceptions to counted curriculum lessons in scope", () => {
  const item = {
    courseId: "c",
    id: "retired",
    position: 1,
    fields: { slug: "retired", state: "retired" },
  };
  const events = [
    { userId: "a", courseId: "c", title: "Types", lessonId: "retired", ms: start },
    { userId: "a", courseId: "d", title: "Other", lessonId: "other", ms: start },
  ];
  const lessons = [item, { ...item, courseId: "d", id: "other" }];
  expect(courseRecords(seats, events, lessons).lessonIds).toEqual(["retired", "other"]);
  expect(courseRecords(seats, events, lessons, "c").lessonIds).toEqual(["retired"]);
  expect(courseRecords(seats, events, lessons, "missing").lessonIds).toEqual([]);
});
