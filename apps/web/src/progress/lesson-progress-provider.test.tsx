import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn<() => Promise<{ callAgain: boolean }>>());
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  // Rendering to text runs no effects, so run them here.
  useEffect: (effect: () => void) => effect(),
}));
vi.mock("./lesson-progress-action", () => ({
  saveLessonsWatchedSignedOut: save,
  setLessonCompletion: vi.fn(),
}));
vi.mock("./course-completion-review", () => ({ CourseCompletionReview: () => null }));

import { LessonProgressProvider } from "./lesson-progress-provider";

beforeEach(() => {
  vi.stubGlobal("React", React);
  save.mockReset().mockResolvedValue({ callAgain: false });
});
afterEach(() => vi.unstubAllGlobals());

const page = (hasLessonsToSave: boolean) =>
  renderToStaticMarkup(
    <LessonProgressProvider
      initialCompletedLessonIds={[]}
      isAuthenticated
      hasLessonsToSave={hasLessonsToSave}
    >
      Lesson
    </LessonProgressProvider>,
  );

it("asks to save lessons watched signed out only when this browser holds some", async () => {
  expect(page(false)).toBe("Lesson");
  expect(save).not.toHaveBeenCalled();
  expect(page(true)).toBe("Lesson");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(save).toHaveBeenCalledOnce();
});

it("asks a second time only when told to, and never a third", async () => {
  save.mockResolvedValue({ callAgain: true });
  page(true);
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(save).toHaveBeenCalledTimes(2);
});

it("shows the page when that request never arrives", async () => {
  save.mockRejectedValue(new Error("offline"));
  expect(page(true)).toBe("Lesson");
  // An unhandled rejection would fail this run.
  await new Promise((resolve) => setTimeout(resolve, 5));
});
