import { cookies } from "next/headers";

import { getCourseBySlug } from "../content/course";
import { getLessonById } from "../content/lesson";
import { completeCourseIfFinished } from "./course-progress";
import { completeNewResourcesForUser } from "./resource-progress";

/** How many finished lessons a signed-out browser keeps for sign-in. Not a viewing limit. */
const ANONYMOUS_LESSON_LIMIT = 4;

const ANONYMOUS_LESSON_COOKIE = "egghead-anonymous-completions-v1";
const ANONYMOUS_LESSON_COOKIE_MAX_AGE = 60 * 60 * 24 * 15;

type AnonymousCompletionWriteResult = {
  status: "recorded" | "limit_reached";
};

/** `finishedAt` in milliseconds, or null where the cookie has no time that can be read. */
type HeldLesson = { id: string; finishedAt: number | null };

/** `member` is set before anything is saved: only they can have these. */
type HeldLessons = { member: string | null; lessons: HeldLesson[] };

/** The cookie is a list of lesson ids, or that list with its member. A number right after an id
 * is when that lesson was finished. Cookies from before there were times have none, and code
 * that doesn't know about times skips the numbers. */
function parseHeldLessons(value: string | undefined): HeldLessons {
  const none = { member: null, lessons: [] };
  if (!value) return none;

  try {
    const parsed: unknown = JSON.parse(value);
    const owned = typeof parsed === "object" && parsed !== null && "member" in parsed;
    const member = owned && typeof parsed.member === "string" ? parsed.member : null;
    const list: unknown = owned && "lessonIds" in parsed ? parsed.lessonIds : parsed;
    if (!Array.isArray(list) || (owned && !member)) return none;

    const lessons = new Map<string, HeldLesson>();
    for (const [index, id] of list.entries()) {
      if (lessons.size === ANONYMOUS_LESSON_LIMIT) break;
      if (typeof id !== "string" || id.length === 0 || id.length > 255 || lessons.has(id)) continue;
      const time: unknown = list[index + 1];
      lessons.set(id, {
        id,
        finishedAt: typeof time === "number" && Number.isFinite(time) ? time : null,
      });
    }
    return { member, lessons: [...lessons.values()] };
  } catch {
    return none;
  }
}

/** The cookie is the visitor's own input, so a time in it only counts within the days the cookie
 * lasts. Without one, the lesson counts as finished now. */
function finishedWithin({ finishedAt }: HeldLesson, now: number) {
  const earliest = now - ANONYMOUS_LESSON_COOKIE_MAX_AGE * 1000;
  return new Date(Math.min(Math.max(finishedAt ?? now, earliest), now));
}

async function heldLessons() {
  const cookieStore = await cookies();
  const held = parseHeldLessons(cookieStore.get(ANONYMOUS_LESSON_COOKIE)?.value);
  return {
    ...held,
    hold: ({ member, lessons }: HeldLessons) => {
      const lessonIds = lessons.flatMap(({ id, finishedAt }) =>
        finishedAt === null ? [id] : [id, finishedAt],
      );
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
      );
    },
    forget: () => cookieStore.delete(ANONYMOUS_LESSON_COOKIE),
  };
}

export async function readAnonymousCompletedLessonIds(): Promise<string[]> {
  return (await heldLessons()).lessons.map(({ id }) => id);
}

/** Whether this browser holds lessons that can be saved to this member. */
export async function hasLessonsToSaveFor(userId: string) {
  const { member, lessons } = await heldLessons();
  return lessons.length > 0 && (member === null || member === userId);
}

// Anonymous progress is best-effort: response cookie writes cannot be merged atomically across
// tabs, so simultaneous completions may race. One answered only after a sign-in and both claim
// calls would bring back a list with no member. Authenticated progress remains database-backed.
export async function recordAnonymousLessonCompletion(
  resourceId: string,
): Promise<AnonymousCompletionWriteResult> {
  const { member, lessons, hold } = await heldLessons();

  if (lessons.some(({ id }) => id === resourceId)) {
    return { status: "recorded" };
  }

  if (lessons.length >= ANONYMOUS_LESSON_LIMIT) {
    return { status: "limit_reached" };
  }

  hold({ member, lessons: [...lessons, { id: resourceId, finishedAt: Date.now() }] });

  return { status: "recorded" };
}

/** Save the lessons this browser watched signed out to the member, in two calls.
 * The first only writes the member into the cookie. The second saves, and runs
 * only once the browser has sent that cookie back. So if any answer is lost,
 * either nothing was saved yet, or nobody else can get these lessons.
 *
 * The cookie is the visitor's own input: it gives at most
 * `ANONYMOUS_LESSON_LIMIT` ids, and only the id of a real lesson is stored.
 * Each keeps the time it was finished, and a course they finish gets the time
 * of its last lesson, so nothing looks as if it was watched at sign-in.
 * Saving twice changes nothing, and a failure leaves them for this member.
 * `onSaved` runs once the lessons are stored, even if their course then fails.
 */
export async function claimAnonymousLessonCompletions(userId: string, onSaved?: () => void) {
  const { member, lessons: held, hold, forget } = await heldLessons();
  if (held.length === 0 || (member !== null && member !== userId)) {
    return { callAgain: false };
  }
  if (member === null) {
    hold({ member: userId, lessons: held });
    return { callAgain: true };
  }

  // Null only when there is no such lesson. A database that can't answer throws.
  const now = Date.now();
  const found = await Promise.all(
    held.map(async (heldLesson) => {
      const lesson = await getLessonById(heldLesson.id);
      return lesson && { lesson, finishedAt: finishedWithin(heldLesson, now) };
    }),
  );
  const claimed = found.filter((item) => item !== null);
  const lessons = claimed.map(({ lesson }) => lesson);
  if (claimed.length > 0) {
    await completeNewResourcesForUser({
      userId,
      resources: claimed.map(({ lesson, finishedAt }) => ({ resourceId: lesson.id, finishedAt })),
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
