// Courses that are on the site more than once. Every lesson of a copy is in the full
// course too, so a copy's address, and all under it, goes there.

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

const copyNames = COPIES.map(({ name, endings }) => `${name}(?:${endings.join("|")})`).join("|");
/** The names of the copies, for a pattern that must leave them to the proxy. */
export const LOOK_ALIKE_COURSE_PATTERN = `(?:${copyNames})`;
/** Every address of a copy that gets a forward: the course at three places, a lesson at one. */
export const LOOK_ALIKE_PATH_PATTERN = `(?:(?:courses|playlists)/(?=[^/]+/?$))?${LOOK_ALIKE_COURSE_PATTERN}(?:/[^/]+)?`;

const coursePath = /^\/(?:courses\/|playlists\/)?([^/]+)$/;
const doublePath = /^\/(?:lessons\/)?([^/]+)$/;
const embedPath = /^\/lessons\/([^/]+)\/embed$/;
const entryPath = /^\/([^/]+)\/([^/]+)$/;

/**
 * Where an address of a copy or of a double lesson leads, in one step. A name that the
 * full course doesn't have is kept, so it ends at that course's "Page not found".
 */
export function lookAlikeDestination(pathname: string): string | undefined {
  const path = pathname.toLowerCase().replaceAll("%7e", "~");

  const course = LOOK_ALIKE_COURSES.get(coursePath.exec(path)?.[1] ?? "");
  if (course) return `/${course}`;

  const double = DOUBLE_LESSONS.get(doublePath.exec(path)?.[1] ?? "");
  if (double) return `/${double.course}/${double.stays}`;

  const player = DOUBLE_LESSONS.get(embedPath.exec(path)?.[1] ?? "");
  if (player) return `/lessons/${player.stays}/embed`;

  const [, collection = "", entry = ""] = entryPath.exec(path) ?? [];
  const full = LOOK_ALIKE_COURSES.get(collection);
  const inCourse = full ?? collection;
  const twice = DOUBLE_LESSONS.get(entry);
  if (twice?.course === inCourse) return `/${inCourse}/${twice.stays}`;
  return full && `/${full}/${entry}`;
}
