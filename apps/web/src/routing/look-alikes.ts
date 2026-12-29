// Copies of a course, lessons that are in their course twice, and lessons that were
// recorded again. The old address goes to the one that stays. Every lesson of a course's
// copy is in the full course too.

/** The full course, and what its copies are called: a name, and its endings if it has any. */
const COPIES = [
  { full: "css-fundamentals-238ce697", name: "css-fundamentals", endings: [""] },
  {
    full: "thinking-reactively-with-rxjs",
    name: "thinking-reactively-with-rxjs",
    endings: ["-resource"],
  },
  {
    full: "mocking-websocket-apis-with-mock-service-worker-9933b7f5",
    name: "mocking-websocket-apis-with-mock-service-worker",
    endings: ["-8c0c4c12", "-bb58eb2a", "-9ab624cd", "-464847dd"],
  },
  {
    full: "effective-runtime-type-checks-with-zod-22abf5f9",
    name: "effective-runtime-type-checks-with-zod",
    endings: ["-49b531d9", "-344942c9", "-ec4c07de"],
  },
] as const;

export const LOOK_ALIKE_COURSES: ReadonlyMap<string, string> = new Map(
  COPIES.flatMap(({ full, name, endings }) =>
    endings.map((ending) => [name + ending, full] as const),
  ),
);

/** Lessons that are in their course twice. The first name goes, the second stays. */
export const DOUBLE_LESSONS: ReadonlyMap<
  string,
  { readonly course: string; readonly stays: string }
> = new Map([
  [
    "install-mock-service-worker-msw-fefi6",
    {
      course: "mocking-websocket-apis-with-mock-service-worker-9933b7f5",
      stays: "install-mock-service-worker-msw~fefi6",
    },
  ],
  [
    "delete-documents-in-mongodb-collections-using-deleteone-and-deletemany-vu2o7",
    {
      course: "get-started-with-mongo-db~2me9z",
      stays: "delete-documents-in-mongo-db-collections-using-delete-one-and-delete-many~vu2o7",
    },
  ],
  [
    "access-mongo-databases-from-mongodb-compass-cb5n2",
    {
      course: "get-started-with-mongo-db~2me9z",
      stays: "access-mongo-databases-from-mongo-db-compass~cb5n2",
    },
  ],
]);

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
