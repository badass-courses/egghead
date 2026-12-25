import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn<() => Promise<void>>());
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
  save.mockReset().mockResolvedValue();
});
afterEach(() => vi.unstubAllGlobals());

const page = (hasLessonsToSave?: boolean) =>
  renderToStaticMarkup(
    <LessonProgressProvider
      initialCompletedLessonIds={[]}
      isAuthenticated
      {...(hasLessonsToSave === undefined ? {} : { hasLessonsToSave })}
    >
      Lesson
    </LessonProgressProvider>,
  );

it("asks to save lessons watched signed out only when this browser holds some", () => {
  expect([page(), page(false)]).toEqual(["Lesson", "Lesson"]);
  expect(save).not.toHaveBeenCalled();
  expect(page(true)).toBe("Lesson");
  expect(save).toHaveBeenCalledOnce();
});

it("shows the page when that request never arrives", async () => {
  save.mockRejectedValue(new Error("offline"));
  expect(page(true)).toBe("Lesson");
  // An unhandled rejection would fail this run.
  await new Promise((resolve) => setTimeout(resolve, 5));
});
