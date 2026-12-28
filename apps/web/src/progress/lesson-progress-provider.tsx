"use client";

import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useOptimistic,
  useState,
  type ReactNode,
} from "react";

import { CourseCompletionReview } from "./course-completion-review";
import {
  saveLessonsWatchedSignedOut,
  setLessonCompletion,
  type SetLessonCompletionResult,
} from "./lesson-progress-action";
import type { LessonProgressSource } from "./lesson-progress-sources";

export type LessonProgressFeedback =
  | { status: "idle"; message: null }
  | { status: "saving"; message: "Saving lesson progress" }
  | { status: "completed"; message: "Lesson marked as watched" }
  | {
      status: "anonymous_completed";
      message: "Lesson watched." | "Lesson watched. Sign in to keep your progress.";
    }
  | { status: "uncompleted"; message: "Lesson marked as unwatched" }
  | {
      status: "authentication_required" | "anonymous_limit_reached";
      message:
        | "This lesson wasn’t saved. Sign in to save your progress."
        | "This change wasn’t saved. Sign in to save your progress."
        | null;
    }
  | { status: "invalid_resource"; message: "This lesson could not be marked as watched" }
  | { status: "failed"; message: "Lesson progress could not be saved" }
  | {
      status: "course_completion_failed";
      message: "Lesson progress saved, but course completion could not be saved";
    };

export type LessonProgressCourse = {
  id: string;
  slug: string;
  title: string;
  lessonCount: number;
};

type LessonProgressContextValue = {
  completedLessonIds: ReadonlySet<string>;
  isAuthenticated: boolean;
  completeLesson: (resourceId: string, source?: LessonProgressSource) => void;
  uncompleteLesson: (resourceId: string) => void;
  feedbackForLesson: (resourceId: string) => LessonProgressFeedback;
  isLessonCompleted: (resourceId: string) => boolean;
};

type CompletionIntent = { resourceId: string; completed: boolean };

const idleFeedback: LessonProgressFeedback = { status: "idle", message: null };

function applyCompletionIntent(
  completedLessonIds: ReadonlySet<string>,
  intent: CompletionIntent,
): ReadonlySet<string> {
  const next = new Set(completedLessonIds);
  if (intent.completed) next.add(intent.resourceId);
  else next.delete(intent.resourceId);
  return next;
}

export function feedbackForResult(
  result: SetLessonCompletionResult,
  completed: boolean,
  freeMode = false,
): LessonProgressFeedback {
  switch (result.status) {
    case "saved":
      return completed
        ? { status: "completed", message: "Lesson marked as watched" }
        : { status: "uncompleted", message: "Lesson marked as unwatched" };
    case "anonymous_saved":
      return {
        status: "anonymous_completed",
        message: freeMode ? "Lesson watched." : "Lesson watched. Sign in to keep your progress.",
      };
    case "course_sync_failed":
      return {
        status: "course_completion_failed",
        message: "Lesson progress saved, but course completion could not be saved",
      };
    case "anonymous_limit_reached":
    case "authentication_required":
      if (freeMode) return { status: result.status, message: null };
      return {
        status: result.status,
        message: completed
          ? "This lesson wasn’t saved. Sign in to save your progress."
          : "This change wasn’t saved. Sign in to save your progress.",
      };
    case "invalid_resource":
      return { status: "invalid_resource", message: "This lesson could not be marked as watched" };
    case "failed":
      return { status: "failed", message: "Lesson progress could not be saved" };
    default:
      result satisfies never;
      return { status: "failed", message: "Lesson progress could not be saved" };
  }
}

async function saveWatchedSignedOut() {
  const { callAgain } = await saveLessonsWatchedSignedOut();
  if (callAgain) await saveLessonsWatchedSignedOut();
}

const LessonProgressContext = createContext<LessonProgressContextValue | null>(null);

// The player can finish before progress streams in. Start the write immediately
// so leaving the lesson cannot discard it, then let the controls adopt its result.
type PlaybackCompletion = {
  courseSlug: string;
  pending: { resourceId: string; result: Promise<SetLessonCompletionResult> } | null;
  complete: LessonProgressContextValue["completeLesson"] | null;
};

const CoursePlaybackContext = createContext<React.RefObject<PlaybackCompletion> | null>(null);

export function CoursePlaybackProvider({
  children,
  courseSlug,
}: {
  children: ReactNode;
  courseSlug: string;
}) {
  const completion = useRef<PlaybackCompletion>({ courseSlug, pending: null, complete: null });
  return (
    <CoursePlaybackContext.Provider value={completion}>{children}</CoursePlaybackContext.Provider>
  );
}

export function usePlayerCompletion() {
  const progress = useContext(LessonProgressContext);
  const playback = useContext(CoursePlaybackContext);
  if (progress) return progress.completeLesson;
  if (!playback) throw new Error("Lesson player requires a progress or course playback provider");

  return (resourceId: string, source: LessonProgressSource) => {
    const completion = playback.current;
    if (completion.complete) completion.complete(resourceId, source);
    else if (!completion.pending) {
      const result = setLessonCompletion({
        resourceId,
        completed: true,
        source,
        courseSlug: completion.courseSlug,
      }).catch((): SetLessonCompletionResult => ({ status: "failed", promptCourseReview: false }));
      completion.pending = { resourceId, result };
    }
  };
}

/**
 * Shows server-owned lesson progress. `initialCompletedLessonIds` is the server
 * snapshot and the only source of truth: pending writes are layered on top
 * optimistically and fall away when the action's re-render arrives.
 */
export function LessonProgressProvider({
  children,
  course,
  initialCompletedLessonIds,
  isAuthenticated,
  freeMode = false,
  hasLessonsToSave,
}: {
  children: ReactNode;
  course?: LessonProgressCourse;
  initialCompletedLessonIds: string[];
  isAuthenticated: boolean;
  freeMode?: boolean;
  /** Required, so a page that leaves it out fails the type check. */
  hasLessonsToSave: boolean;
}) {
  // One try for each page. The answer re-renders this page with the saved ticks.
  useEffect(() => {
    if (hasLessonsToSave) saveWatchedSignedOut().catch(() => undefined);
  }, [hasLessonsToSave]);

  const serverCompletedLessonIds = useMemo<ReadonlySet<string>>(
    () => new Set(initialCompletedLessonIds),
    [initialCompletedLessonIds],
  );
  const [completedLessonIds, addCompletionIntent] = useOptimistic(
    serverCompletedLessonIds,
    applyCompletionIntent,
  );
  const [feedbackByLesson, setFeedbackByLesson] = useState<
    ReadonlyMap<string, LessonProgressFeedback>
  >(() => new Map());
  const [isCourseReviewOpen, setIsCourseReviewOpen] = useState(false);
  const courseSlug = course?.slug;

  const setFeedback = useCallback((resourceId: string, feedback: LessonProgressFeedback) => {
    setFeedbackByLesson((current) => new Map(current).set(resourceId, feedback));
  }, []);

  const saveCompletion = useCallback(
    (
      resourceId: string,
      completed: boolean,
      source: LessonProgressSource,
      pending?: Promise<SetLessonCompletionResult>,
    ) => {
      if (feedbackByLesson.get(resourceId)?.status === "saving") return;
      if (!pending && completedLessonIds.has(resourceId) === completed) return;

      setFeedback(resourceId, { status: "saving", message: "Saving lesson progress" });
      startTransition(async () => {
        addCompletionIntent({ resourceId, completed });

        let result: SetLessonCompletionResult;
        try {
          result = await (pending ??
            setLessonCompletion({ resourceId, completed, source, courseSlug }));
        } catch {
          result = { status: "failed", promptCourseReview: false };
        }

        setFeedback(resourceId, feedbackForResult(result, completed, freeMode));
        if (result.promptCourseReview) setIsCourseReviewOpen(true);
      });
    },
    [addCompletionIntent, completedLessonIds, courseSlug, feedbackByLesson, freeMode, setFeedback],
  );

  const completeLesson = useCallback(
    (resourceId: string, source: LessonProgressSource = "lesson_progress_control") =>
      saveCompletion(resourceId, true, source),
    [saveCompletion],
  );

  const playback = useContext(CoursePlaybackContext);
  useLayoutEffect(() => {
    if (!playback) return undefined;
    const completion = playback.current;
    completion.complete = completeLesson;
    if (completion.pending) {
      const { resourceId, result } = completion.pending;
      completion.pending = null;
      saveCompletion(resourceId, true, "lesson_player_ended", result);
    }
    return () => {
      completion.complete = null;
    };
  }, [playback, completeLesson, saveCompletion]);

  const uncompleteLesson = useCallback(
    (resourceId: string) => saveCompletion(resourceId, false, "lesson_progress_control"),
    [saveCompletion],
  );

  const isLessonCompleted = useCallback(
    (resourceId: string) => completedLessonIds.has(resourceId),
    [completedLessonIds],
  );

  const feedbackForLesson = useCallback(
    (resourceId: string) => feedbackByLesson.get(resourceId) ?? idleFeedback,
    [feedbackByLesson],
  );

  const value = useMemo<LessonProgressContextValue>(
    () => ({
      completedLessonIds,
      isAuthenticated,
      completeLesson,
      uncompleteLesson,
      feedbackForLesson,
      isLessonCompleted,
    }),
    [
      completedLessonIds,
      completeLesson,
      feedbackForLesson,
      isAuthenticated,
      isLessonCompleted,
      uncompleteLesson,
    ],
  );

  return (
    <LessonProgressContext.Provider value={value}>
      {children}
      {course ? (
        <CourseCompletionReview
          course={course}
          lessonCount={course.lessonCount}
          onClose={() => setIsCourseReviewOpen(false)}
          open={isCourseReviewOpen}
        />
      ) : null}
    </LessonProgressContext.Provider>
  );
}

export function useLessonProgress() {
  const context = useContext(LessonProgressContext);

  if (!context) {
    throw new Error("useLessonProgress must be used within a LessonProgressProvider");
  }

  return context;
}
