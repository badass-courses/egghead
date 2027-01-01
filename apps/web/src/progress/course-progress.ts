import { progressTransaction } from "./progress-writer";

export type CourseReview = {
  rating: number;
  comment: string;
  submittedAt: string;
};

export type CourseProgressSyncState = {
  completed: boolean;
  completedAt: string | null;
  reviewSubmitted: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldsFromJson(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};

  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function courseReviewFromFields(value: unknown): CourseReview | null {
  const review = fieldsFromJson(value)["review"];
  if (!isRecord(review)) return null;

  const rating = review["rating"];
  const comment = review["comment"];
  const submittedAt = review["submittedAt"];

  if (
    typeof rating !== "number" ||
    !Number.isInteger(rating) ||
    rating < 1 ||
    rating > 7 ||
    typeof comment !== "string" ||
    typeof submittedAt !== "string"
  ) {
    return null;
  }

  return { rating, comment, submittedAt };
}

export async function syncCourseProgressForUser(input: {
  userId: string;
  courseId: string;
  lessonIds: readonly string[];
}): Promise<CourseProgressSyncState> {
  const { userId, courseId } = input;
  const lessonIds = [...new Set(input.lessonIds.filter(Boolean))];

  return progressTransaction(async ({ read, write }) => {
    if (lessonIds.length > 0) {
      const [count] = await read("countCompleted", [userId, ...lessonIds]);
      const completed = Number(count?.["completedCount"] ?? 0) === lessonIds.length;
      const fields = JSON.stringify({
        source: completed ? "all_lessons_completed" : "course_lessons_incomplete",
        localOnly: true,
      });
      if (completed) await write("complete", [userId, courseId, fields]);
      else await write("uncomplete", [fields, userId, courseId]);
    }

    const [row] = await read("row", [userId, courseId]);
    const completedAt: unknown = row?.["completedAt"];
    return {
      completed: completedAt instanceof Date,
      completedAt: completedAt instanceof Date ? completedAt.toISOString() : null,
      reviewSubmitted: courseReviewFromFields(row?.["fields"]) !== null,
    };
  });
}

/** Marks the course complete if every lesson in it is, as of the lesson finished
 * last. Unlike the recount after a learner's own click, it never takes a
 * completion away or touches a course that is already complete: this runs
 * unasked, and maybe days after that lesson.
 */
export async function completeCourseIfFinished(input: {
  userId: string;
  courseId: string;
  lessonIds: readonly string[];
}) {
  const { userId, courseId } = input;
  const lessonIds = [...new Set(input.lessonIds.filter(Boolean))];
  if (lessonIds.length === 0) return;

  await progressTransaction(async ({ read, write }) => {
    const [row] = await read("row", [userId, courseId]);
    if (row?.["completedAt"]) return;
    const [count] = await read("countCompleted", [userId, ...lessonIds]);
    const latest: unknown = count?.["latestCompletedAt"];
    if (Number(count?.["completedCount"] ?? 0) !== lessonIds.length) return;
    if (typeof latest !== "string") return;
    const fields = JSON.stringify({ source: "all_lessons_completed", localOnly: true });
    await write("completeAt", [userId, courseId, latest, fields]);
  });
}

export async function saveCourseReviewForUser(input: {
  userId: string;
  courseId: string;
  rating: number;
  comment: string;
}) {
  const { userId, courseId } = input;
  const review: CourseReview = {
    rating: input.rating,
    comment: input.comment,
    submittedAt: new Date().toISOString(),
  };
  const fields = JSON.stringify({ source: "course_review_submission", localOnly: true, review });

  return progressTransaction(async ({ read, write }) => {
    if ((await write("review", [fields, userId, courseId])) > 0) {
      return { status: "saved" as const, review };
    }

    const [row] = await read("row", [userId, courseId]);
    return row
      ? { status: "course_incomplete" as const, review: null }
      : { status: "missing_progress" as const, review: null };
  });
}
