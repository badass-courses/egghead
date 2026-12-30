// Copies of a course, lessons that are in their course twice, and lessons that were
// recorded again: every old address takes one step to the one that stays, on both hosts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";

import { proxy } from "../../src/proxy";
import names from "../../src/routing/former-names.json";
import {
  CONTENT_GAP_REDIRECTS,
  contentForward,
  contentGapDestination,
  courseHomeDestination,
  LEGACY_REDIRECTS,
  movedPageDestination,
} from "../../src/routing/legacy-redirects";
import { DOUBLE_LESSONS, LOOK_ALIKE_COURSES } from "@egghead/core/look-alikes";
import { RECORDED_AGAIN } from "../../src/routing/look-alikes";
import { REPLACED_LESSONS, replacedLessonDestination } from "../../src/routing/replaced-lessons";
import { firstMatch, redirects, resolveAppRoute } from "./route-table";

const MSW = "mocking-websocket-apis-with-mock-service-worker";
const ZOD = "effective-runtime-type-checks-with-zod";
const MONGO = "get-started-with-mongo-db~2me9z";
const DELETING = "delete-documents-in-mongodb-collections-using-deleteone-and-deletemany-vu2o7";
const COMPASS = "access-mongo-databases-from-mongodb-compass-cb5n2";

const courses = [
  ["css-fundamentals", "css-fundamentals-238ce697"],
  ["thinking-reactively-with-rxjs-resource", "thinking-reactively-with-rxjs"],
  [`${MSW}-8c0c4c12`, `${MSW}-9933b7f5`],
  [`${MSW}-bb58eb2a`, `${MSW}-9933b7f5`],
  [`${MSW}-9ab624cd`, `${MSW}-9933b7f5`],
  [`${MSW}-464847dd`, `${MSW}-9933b7f5`],
  [`${ZOD}-49b531d9`, `${ZOD}-22abf5f9`],
  [`${ZOD}-344942c9`, `${ZOD}-22abf5f9`],
  [`${ZOD}-ec4c07de`, `${ZOD}-22abf5f9`],
] as const;

const doubles = [
  [
    `${MSW}-9933b7f5`,
    "install-mock-service-worker-msw-fefi6",
    "install-mock-service-worker-msw~fefi6",
  ],
  [
    MONGO,
    DELETING,
    "delete-documents-in-mongo-db-collections-using-delete-one-and-delete-many~vu2o7",
  ],
  [MONGO, COMPASS, "access-mongo-databases-from-mongo-db-compass~cb5n2"],
] as const;

const FAUNA = "/the-complete-guide-to-faunadb-74bef44b/faunadb-";
const recordedAgain = [
  ["egghead-an-introduction-to-faunadb", `${FAUNA}an-introduction-to-faunadb`],
  ["egghead-creating-your-first-faunadb-database", `${FAUNA}creating-your-first-faunadb-database`],
  [
    "egghead-overview-of-the-faunadb-query-language",
    `${FAUNA}overview-of-the-faunadb-query-language-fql`,
  ],
  [
    "egghead-fql-page-objects-can-be-arguments-to-array-functions",
    `${FAUNA}fql-page-objects-can-be-arguments-to-array-functions`,
  ],
  ["egghead-using-fql-lambdas-in-array-functions", `${FAUNA}using-fql-lambda-in-array-functions`],
  [
    "egghead-accessing-fields-through-refs-with-select",
    `${FAUNA}accessing-fields-through-refs-with-select`,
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
] as const;

const courseForwards = courses.flatMap(([copy, full]) => [
  [`/${copy}`, `/${full}`] as const,
  [`/courses/${copy}`, `/${full}`] as const,
  [`/playlists/${copy}`, `/${full}`] as const,
  [`/${copy}/some-lesson`, `/${full}/some-lesson`] as const,
  [`/${copy}/some-lesson~a1b2c`, `/${full}/some-lesson~a1b2c`] as const,
]);
const lessonForwards = [
  ...doubles.flatMap(([course, goes, stays]) => [
    [`/${course}/${goes}`, `/${course}/${stays}`] as const,
    [`/${goes}`, `/${course}/${stays}`] as const,
    [`/lessons/${goes}`, `/${course}/${stays}`] as const,
    [`/lessons/${goes}/embed`, `/lessons/${stays}/embed`] as const,
  ]),
  ...recordedAgain.flatMap(([older, newer]) => [
    [`/${older}`, newer] as const,
    [`/lessons/${older}`, newer] as const,
    [
      `/lessons/${older}/embed`,
      `/lessons/${newer.slice(newer.lastIndexOf("/") + 1)}/embed`,
    ] as const,
  ]),
  // Both at once: the double lesson, under a copy of its course.
  [
    `/${MSW}-464847dd/install-mock-service-worker-msw-fefi6`,
    `/${MSW}-9933b7f5/install-mock-service-worker-msw~fefi6`,
  ] as const,
];
const forwards = [...courseForwards, ...lessonForwards];

function visit(path: string, method = "GET", host = "egghead.io") {
  return proxy(new NextRequest(`https://${host}${path}`, { method, headers: { host } }));
}
const goesOn = (response: Response) => response.headers.get("x-middleware-next") === "1";

void test("the lists name these courses and lessons, and no others", () => {
  assert.deepEqual([...LOOK_ALIKE_COURSES], courses);
  assert.deepEqual(
    [...DOUBLE_LESSONS].map(([goes, { course, stays }]) => [course, goes, stays]),
    doubles,
  );
  assert.deepEqual([...RECORDED_AGAIN], recordedAgain);
});

void test("every old address takes one permanent step, and the query comes along", () => {
  const query = "?ref=a%2Bb&ref=two&empty=";
  for (const [from, to] of forwards) {
    assert.equal(firstMatch(redirects, from), undefined, `Next leaves ${from} to the proxy`);
    for (const method of ["GET", "HEAD"]) {
      const response = visit(from + query, method);
      assert.equal(response.status, 308, from);
      assert.equal(response.headers.get("location"), `https://egghead.io${to}${query}`);
      const old = visit(`${from}?discard=yes`, method, "app.egghead.io");
      assert.equal(old.status, 308, from);
      assert.equal(old.headers.get("location"), `https://egghead.io${to}`);
    }
  }
});

void test("capitals and an encoded tilde lead to the same page", () => {
  for (const [from, to] of forwards) {
    for (const path of [from.toUpperCase(), from.replaceAll("~", "%7E")]) {
      assert.equal(firstMatch(redirects, path), undefined, path);
      assert.equal(visit(path).headers.get("location"), `https://egghead.io${to}`, path);
    }
  }
});

void test("a course and its lessons take one step with a slash at the end too", () => {
  for (const [from, to] of courseForwards) {
    assert.equal(firstMatch(redirects, `${from}/`), undefined, from);
    assert.equal(visit(`${from}/`).headers.get("location"), `https://egghead.io${to}`, from);
  }
  // A single lesson loses the slash first, like the other lessons that were replaced.
  for (const [from] of lessonForwards.slice(0, -1))
    assert.equal(firstMatch(redirects, `${from}/`)?.destination, from);
});

void test("the page it leads to stays where it is", () => {
  for (const [, to] of forwards) {
    assert.equal(firstMatch(redirects, to), undefined, to);
    assert.ok(goesOn(visit(to)), to);
    assert.ok(resolveAppRoute(to), to);
  }
});

void test("a lesson nobody knows ends at the full course's own Page not found", () => {
  for (const [copy, full] of courses) {
    const to = `/${full}/no-such-lesson`;
    assert.equal(
      visit(`/${copy}/no-such-lesson`).headers.get("location"),
      `https://egghead.io${to}`,
    );
    assert.ok(goesOn(visit(to)), to);
  }
});

void test("nothing else is touched", () => {
  for (const path of [
    // Off the lists, but without a full course to go to.
    "/another-course~kyb1h",
    "/pure-react-pro-07813b66",
    // Names that only begin or end like a copy's.
    "/css-fundamentals-2",
    "/css-fundamentals-238ce697/css-fundamentals",
    "/my-css-fundamentals",
    `/${MSW}`,
    `/${ZOD}-12345678/some-lesson`,
    // A lesson's own name in another course is another lesson.
    `/some-course/${COMPASS}`,
    "/some-course/elm-elm-in-7-minutes",
    `/${MSW}-9933b7f5/${COMPASS}`,
    // Addresses nobody ever had.
    "/css-fundamentals/some-lesson/more",
    "/courses/css-fundamentals/some-lesson",
    `/lessons/${COMPASS}/embed/more`,
    `/${COMPASS}/embed`,
  ]) {
    assert.equal(contentForward(path), undefined, path);
    assert.ok(goesOn(visit(path)), path);
  }
  for (const path of ["/css-fundamentals/some-lesson", `/lessons/${COMPASS}`])
    assert.ok(goesOn(visit(path, "POST")), path);
});

void test("the slash rule and the playlist alias skip the copies only", () => {
  for (const path of [
    "/css-fundamentals-238ce697",
    "/css-fundamentals-2",
    "/css-fundamentals/some-lesson/more",
    "/courses/css-fundamentals/some-lesson",
    "/css-fundamentals-238ce697/some-lesson",
  ])
    assert.equal(firstMatch(redirects, `${path}/`)?.destination, path);
  for (const course of ["css-fundamentals-238ce697", "css-fundamentals-2"])
    assert.equal(firstMatch(redirects, `/playlists/${course}`)?.destination, `/courses/${course}`);
});

void test("no other list still ends at an address that goes", () => {
  const ends = [
    ...Object.values(names.course),
    ...Object.values(names.lesson),
    ...Object.values(names.podcast),
    ...CONTENT_GAP_REDIRECTS.map(({ destination }) => destination),
    ...LEGACY_REDIRECTS.map(({ destination }) => destination),
    ...REPLACED_LESSONS.values(),
  ];
  assert.ok(ends.length > 1000);
  for (const end of ends) assert.equal(contentForward(end), undefined, end);
  for (const [from] of forwards) {
    for (const other of [
      contentGapDestination,
      courseHomeDestination,
      movedPageDestination,
      replacedLessonDestination,
    ])
      assert.equal(other(from), undefined, `${from} has one rule`);
  }
});
