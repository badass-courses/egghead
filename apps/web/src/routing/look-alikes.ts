// Copies of a course, lessons that are in their course twice, and lessons that were
// recorded again. The old address goes to the one that stays. Every lesson of a course's
// copy is in the full course too.

import { COPIES, DOUBLE_LESSONS, LOOK_ALIKE_COURSES } from "@egghead/core/look-alikes";

/** Old lessons that their teacher recorded again later. The address goes to the newer one. */
export const RECORDED_AGAIN: ReadonlyMap<string, string> = new Map([
  [
    "egghead-an-introduction-to-faunadb",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-an-introduction-to-faunadb",
  ],
  [
    "egghead-creating-your-first-faunadb-database",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-creating-your-first-faunadb-database",
  ],
  [
    "egghead-overview-of-the-faunadb-query-language",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-overview-of-the-faunadb-query-language-fql",
  ],
  [
    "egghead-fql-page-objects-can-be-arguments-to-array-functions",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-fql-page-objects-can-be-arguments-to-array-functions",
  ],
  [
    "egghead-using-fql-lambdas-in-array-functions",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-using-fql-lambda-in-array-functions",
  ],
  [
    "egghead-accessing-fields-through-refs-with-select",
    "/the-complete-guide-to-faunadb-74bef44b/faunadb-accessing-fields-through-refs-with-select",
  ],
  ["elm-elm-in-7-minutes", "/elm-elm-in-5-minutes"],
  [
    "react-bootstrap-a-typescript-react-project",
    "/typescript-bootstrap-a-typescript-react-project",
  ],
  [
    "react-create-stateless-react-components-using-typescript",
    "/typescript-create-stateless-react-components-using-typescript",
  ],
  [
    "react-create-stateful-react-components-using-typescript",
    "/typescript-create-stateful-react-components-using-typescript",
  ],
]);

const copyNames = COPIES.map(({ name, endings }) => `${name}(?:${endings.join("|")})`).join("|");
/** The names of the copies, for a pattern that must leave them to the proxy. */
export const LOOK_ALIKE_COURSE_PATTERN = `(?:${copyNames})`;
/** Every address of a copy that gets a forward: the course at three places, a lesson at one. */
export const LOOK_ALIKE_PATH_PATTERN = `(?:(?:courses|playlists)/(?=[^/]+/?$))?${LOOK_ALIKE_COURSE_PATTERN}(?:/[^/]+)?`;

const coursePath = /^\/(?:courses\/|playlists\/)?([^/]+)$/;
const lessonPath = /^\/(?:lessons\/)?([^/]+)$/;
const embedPath = /^\/lessons\/([^/]+)\/embed$/;
const entryPath = /^\/([^/]+)\/([^/]+)$/;

function newerLesson(slug = "") {
  const double = DOUBLE_LESSONS.get(slug);
  return double ? `/${double.course}/${double.stays}` : RECORDED_AGAIN.get(slug);
}

/**
 * Where such an address leads, in one step. A lesson name that the full course doesn't
 * have is kept, so it ends at that course's "Page not found".
 */
export function lookAlikeDestination(pathname: string): string | undefined {
  const path = pathname.toLowerCase().replaceAll("%7e", "~");

  const course = LOOK_ALIKE_COURSES.get(coursePath.exec(path)?.[1] ?? "");
  if (course) return `/${course}`;

  const lesson = newerLesson(lessonPath.exec(path)?.[1]);
  if (lesson) return lesson;

  const player = newerLesson(embedPath.exec(path)?.[1]);
  if (player) return `/lessons/${player.slice(player.lastIndexOf("/") + 1)}/embed`;

  const [, collection = "", entry = ""] = entryPath.exec(path) ?? [];
  const full = LOOK_ALIKE_COURSES.get(collection);
  const inCourse = full ?? collection;
  const twice = DOUBLE_LESSONS.get(entry);
  if (twice?.course === inCourse) return `/${inCourse}/${twice.stays}`;
  return full && `/${full}/${entry}`;
}
