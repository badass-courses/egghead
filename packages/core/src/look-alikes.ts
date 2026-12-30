// Copies of a course, and lessons that are in their course twice. egghead.io forwards
// their addresses to the one that stays, and search must not list them again. The
// builder needs the names too, so they are here.

/** The full course, and what its copies are called: a name, and its endings if it has any. */
export const COPIES = [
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
