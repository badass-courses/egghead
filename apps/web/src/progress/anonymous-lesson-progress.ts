import { cookies } from "next/headers";

import { getCourseBySlug } from "../content/course";
import { getLessonById } from "../content/lesson";
import { completeCourseIfFinished } from "./course-progress";
import { completeNewResourcesForUser } from "./resource-progress";

export const ANONYMOUS_LESSON_LIMIT = 3;

const ANONYMOUS_LESSON_COOKIE = "egghead-anonymous-completions-v1";
const ANONYMOUS_LESSON_COOKIE_MAX_AGE = 60 * 60 * 24 * 15;

type AnonymousCompletionWriteResult = {
  status: "recorded" | "limit_reached";
};

/** `member` is set before anything is saved: only they can have these. */
type HeldLessons = { member: string | null; lessonIds: string[] };

/** The cookie is a list of lesson ids, or that list with its member. */
function parseHeldLessons(value: string | undefined): HeldLessons {
  const none = { member: null, lessonIds: [] };
  if (!value) return none;

  try {
    const parsed: unknown = JSON.parse(value);
    const owned = typeof parsed === "object" && parsed !== null && "member" in parsed;
    const member = owned && typeof parsed.member === "string" ? parsed.member : null;
    const list = owned && "lessonIds" in parsed ? parsed.lessonIds : parsed;
    if (!Array.isArray(list) || (owned && !member)) return none;

    const lessonIds = new Set(
      list.filter(
        (resourceId): resourceId is string =>
          typeof resourceId === "string" && resourceId.length > 0 && resourceId.length <= 255,
      ),
    );
    return { member, lessonIds: [...lessonIds].slice(0, ANONYMOUS_LESSON_LIMIT) };
  } catch {
    return none;
  }
}

async function heldLessons() {
  const cookieStore = await cookies();
  const held = parseHeldLessons(cookieStore.get(ANONYMOUS_LESSON_COOKIE)?.value);
  return {
    ...held,
    hold: ({ member, lessonIds }: HeldLessons) =>
      cookieStore.set(
        ANONYMOUS_LESSON_COOKIE,
        JSON.stringify(member ? { member, lessonIds } : lessonIds),
        {
          httpOnly: true,
          maxAge: ANONYMOUS_LESSON_COOKIE_MAX_AGE,
          path: "/",
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
        },
      ),
    forget: () => cookieStore.delete(ANONYMOUS_LESSON_COOKIE),
  };
}

export async function readAnonymousCompletedLessonIds(): Promise<string[]> {
  return (await heldLessons()).lessonIds;
}

/** Whether this browser holds lessons that can be saved to this member. */
export async function hasLessonsToSaveFor(userId: string) {
  const { member, lessonIds } = await heldLessons();
  return lessonIds.length > 0 && (member === null || member === userId);
}

// Anonymous progress is best-effort: response cookie writes cannot be merged atomically across
// tabs, so simultaneous completions may race. One answered only after a sign-in and both claim
// calls would bring back a list with no member. Authenticated progress remains database-backed.
export async function recordAnonymousLessonCompletion(
  resourceId: string,
): Promise<AnonymousCompletionWriteResult> {
  const { member, lessonIds, hold } = await heldLessons();

  if (lessonIds.includes(resourceId)) {
    return { status: "recorded" };
  }

  if (lessonIds.length >= ANONYMOUS_LESSON_LIMIT) {
    return { status: "limit_reached" };
  }

  hold({ member, lessonIds: [...lessonIds, resourceId] });

  return { status: "recorded" };
}

export async function anonymousLessonAccess(resourceId: string) {
  const completedLessonIds = await readAnonymousCompletedLessonIds();

  return {
    canWatch:
      completedLessonIds.length < ANONYMOUS_LESSON_LIMIT || completedLessonIds.includes(resourceId),
  };
}

/** Save the lessons this browser watched signed out to the member, in two calls.
 * The first only writes the member into the cookie. The second saves, and runs
 * only once the browser has sent that cookie back. So if any answer is lost,
 * either nothing was saved yet, or nobody else can get these lessons.
 *
 * The cookie is the visitor's own input: it gives at most
 * `ANONYMOUS_LESSON_LIMIT` ids, and only the id of a real lesson is stored.
 * Saving twice changes nothing, and a failure leaves them for this member.
 * `onSaved` runs once the lessons are stored, even if their course then fails.
 */
export async function claimAnonymousLessonCompletions(userId: string, onSaved?: () => void) {
  const { member, lessonIds: heldIds, hold, forget } = await heldLessons();
  if (heldIds.length === 0 || (member !== null && member !== userId)) {
    return { callAgain: false };
  }
  if (member === null) {
    hold({ member: userId, lessonIds: heldIds });
    return { callAgain: true };
  }

  // Null only when there is no such lesson. A database that can't answer throws.
  const found = await Promise.all(heldIds.map((resourceId) => getLessonById(resourceId)));
  const lessons = found.filter((lesson) => lesson !== null);
  const claimedLessonIds = lessons.map((lesson) => lesson.id);
  if (claimedLessonIds.length > 0) {
    await completeNewResourcesForUser({
      userId,
      resourceIds: claimedLessonIds,
      source: "anonymous_cookie_claim",
    });
    onSaved?.();
    const slugs = new Set(lessons.flatMap((lesson) => lesson.parentCourseSlug ?? []));
    await Promise.all(
      [...slugs].map(async (slug) => {
        const course = await getCourseBySlug(slug);
        if (!course) return;
        const lessonIds = course.lessons.map((lesson) => lesson.id);
        await completeCourseIfFinished({ userId, courseId: course.id, lessonIds });
      }),
    );
  }
  forget();
  return { callAgain: false };
}
