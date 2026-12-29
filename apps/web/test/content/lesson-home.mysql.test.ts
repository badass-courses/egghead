// MySQL 8.4. Runs in `pnpm listing:mysql-test`, on the same disposable database with the
// live schema. Everything happens in one transaction, so no row stays.
//
// A lesson can be in several courses. One of them is its home: its own address leads there.
// Whether a lesson needs a plan, and which single courses open it, are read in the same
// place. These tests hold the first against the statement used before, and home as well.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { isValidElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import Page, { generateMetadata } from "../../src/app/[slug]/[entry]/page";
import { getLessonById, type LessonForPage } from "../../src/content/lesson";
import { lessonRequiresAccess } from "../../src/content/lesson-access";
import { parentCourseRouteContextsForLessonIds } from "../../src/content/lesson-route-context";
import { publishedResourceSql } from "../../src/content/publication";
import { getEggheadSitemapEntriesUncached } from "../../src/content/sitemap";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
let db: mysql.Connection;

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/lesson-page", () => ({
  CourseLessonPageStatic: () => null,
  LessonPlayerExperience: () => null,
  LessonFactsExperience: () => null,
}));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseLessonProgressExperience: () => null,
}));
vi.mock("../../src/content/podcast-page", () => ({ PodcastEpisodePageStatic: () => null }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: db.query.bind(db),
    execute: db.execute.bind(db),
    end: async () => undefined,
  }),
}));

const day = (n: number) => `2026-01-0${n} 00:00:00`;
const courses = {
  big: { playlist: 101, created: day(1), fields: {} },
  small: { playlist: 102, created: day(2), fields: {} },
  quiet: { playlist: 103, created: day(3), fields: { visibility: "Unlisted" } },
  draft: { playlist: 104, created: day(4), fields: { state: "draft" } },
  "twin-a": { playlist: 105, created: day(5), fields: {} },
  "twin-b": { playlist: 106, created: day(5), fields: {} },
  /** A course that has no address. */
  nameless: { playlist: 107, created: day(6), fields: { slug: undefined } },
} as const;
type Course = keyof typeof courses;
const names = ["big", "small", "quiet", "draft", "twin-a", "twin-b", "nameless"] as const;

/** How a lesson can be linked to a course. A section's place is the one it has in the course. */
const ways = {
  first: { position: 0, removed: false },
  second: { position: 1, removed: false },
  removed: { position: 0, removed: true },
  inPart: { position: 1, removed: false, part: "part" },
  takenOutOfPart: { position: 1, removed: true, part: "part" },
  inRemovedPart: { position: 0, removed: true, part: "gone" },
} as const;
type Way = keyof typeof ways;
const everyWay = [
  null,
  "first",
  "second",
  "removed",
  "inPart",
  "takenOutOfPart",
  "inRemovedPart",
] as const;

type Shape = readonly (readonly [Course, Way])[];
const linked = (course: Course, way: Way | null): Shape => (way ? [[course, way]] : []);
const shapes: Shape[] = [
  ...everyWay.flatMap((big) =>
    everyWay.flatMap((small) =>
      ([null, "first", "removed", "inPart"] as const).map((quiet) =>
        [linked("big", big), linked("small", small), linked("quiet", quiet)].flat(),
      ),
    ),
  ),
  [["draft", "first"]],
  [
    ["draft", "first"],
    ["big", "second"],
  ],
  [
    ["twin-b", "first"],
    ["twin-a", "first"],
  ],
  [["nameless", "first"]],
  [
    ["big", "removed"],
    ["nameless", "second"],
  ],
  [
    ["nameless", "removed"],
    ["big", "second"],
  ],
  [
    ["nameless", "first"],
    ["big", "second"],
  ],
  [
    ["quiet", "first"],
    ["nameless", "second"],
  ],
];

/** What the lesson says about itself, and whether it needs a plan in no course and in one. */
const markings = {
  free: { fields: { isProContent: false }, alone: false, inCourse: false },
  authorFree: { fields: { access: "free" }, alone: false, inCourse: false },
  pro: { fields: { isProContent: true }, alone: true, inCourse: true },
  unmarked: { fields: {}, alone: false, inCourse: true },
  // Another row with the same name says free, and only counts for a lesson in a course.
  freeByName: { fields: {}, alone: false, inCourse: false },
} as const;
const lessons = (["free", "authorFree", "pro", "unmarked", "freeByName"] as const).flatMap(
  (marking) =>
    shapes.map((shape, index) => ({ id: `${marking.toLowerCase()}-${index}`, marking, shape })),
);
const lesson = (marking: keyof typeof markings, shape: Shape) => {
  const found = lessons.find(
    (row) => row.marking === marking && JSON.stringify(row.shape) === JSON.stringify(shape),
  );
  if (!found) throw new Error("No such lesson in the fixture");
  return found.id;
};

/** The links that count at all, and the course that should be home by the rule in words. */
const published = (shape: Shape) => shape.filter(([course]) => course !== "draft");
const withAddress = (shape: Shape) => published(shape).filter(([course]) => course !== "nameless");
function homeOf(shape: Shape): Course | null {
  const [first] = published(shape).toSorted(
    ([a, wayA], [b, wayB]) =>
      Number(a === "nameless") - Number(b === "nameless") ||
      Number(ways[wayA].removed) - Number(ways[wayB].removed) ||
      Number(a === "quiet") - Number(b === "quiet") ||
      ways[wayA].position - ways[wayB].position ||
      courses[b].created.localeCompare(courses[a].created) ||
      a.localeCompare(b),
  );
  return first?.[0] ?? null;
}

const course = (alias: string) => `(${alias}.type = 'course' OR (${alias}.type = 'post'
  AND JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.postType')) = 'course'))`;
/** The statement that chose the course before, kept word for word in what it asks. */
const before = `
  SELECT parent.id, parent.createdAt, directLink.position
  FROM egghead_ContentResourceResource directLink
  JOIN egghead_ContentResource parent
    ON parent.id = directLink.resourceOfId AND parent.deletedAt IS NULL
   ${publishedResourceSql("parent")}
  WHERE directLink.resourceId = ? AND ${course("parent")}
  UNION ALL
  SELECT parent.id, parent.createdAt, sectionLink.position
  FROM egghead_ContentResourceResource lessonLink
  JOIN egghead_ContentResource section
    ON section.id = lessonLink.resourceOfId AND section.deletedAt IS NULL
   ${publishedResourceSql("section")}
  JOIN egghead_ContentResourceResource sectionLink ON sectionLink.resourceId = section.id
  JOIN egghead_ContentResource parent
    ON parent.id = sectionLink.resourceOfId AND parent.deletedAt IS NULL
   ${publishedResourceSql("parent")}
  WHERE lessonLink.resourceId = ? AND section.type = 'section' AND ${course("parent")}
  ORDER BY position ASC, createdAt DESC
  LIMIT 1`;

describe.skipIf(!testUrl)("a lesson's home course", () => {
  const read = new Map<string, { now: LessonForPage; before: string | null }>();

  beforeAll(async () => {
    const url = new URL(testUrl ?? "");
    if (
      url.protocol !== "mysql:" ||
      url.hostname !== "127.0.0.1" ||
      !/^\/[a-zA-Z0-9_]+_test$/.test(url.pathname) ||
      url.search
    ) {
      throw new Error("Expected a disposable loopback MySQL test database");
    }
    db = await mysql.createConnection(url.toString());
    await db.beginTransaction();
    const resources = [
      ...names.map((id) => [
        id,
        "course",
        { slug: id, title: id, legacyRailsPlaylistId: courses[id].playlist, ...courses[id].fields },
        courses[id].created,
      ]),
      ...names.flatMap((id) => [
        [`part-${id}`, "section", {}, day(1)],
        [`gone-${id}`, "section", {}, day(1)],
      ]),
      ...lessons.map(({ id, marking }) => [
        id,
        "lesson",
        { slug: id, title: id, ...markings[marking].fields },
        day(1),
      ]),
      ...lessons
        .filter(({ marking }) => marking === "freeByName")
        .map(({ id }) => [
          `old-${id}`,
          "lesson",
          { slug: id, state: "retired", isProContent: false },
          day(1),
        ]),
    ];
    await db.query(
      "INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt) VALUES ?",
      [
        resources.map(([id, type, fields, created]) => [
          id,
          type,
          "owner",
          JSON.stringify(fields),
          created,
        ]),
      ],
    );
    const links = [
      ...names.flatMap((id) => [
        [id, `part-${id}`, 1, null],
        [id, `gone-${id}`, 0, day(6)],
      ]),
      ...lessons.flatMap(({ id, shape }) =>
        shape.map(([into, name]) => {
          const way = ways[name];
          // In a removed part, the lesson's own link to it is still there.
          const removed = way.removed && name !== "inRemovedPart" ? day(6) : null;
          return "part" in way
            ? [`${way.part}-${into}`, id, 0, removed]
            : [into, id, way.position, removed];
        }),
      ),
    ];
    await db.query(
      "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position, deletedAt) VALUES ?",
      [links],
    );
    await mapInOrder(lessons, async ({ id }) => {
      const now = await getLessonById(id);
      if (!now) throw new Error(`Missing ${id}`);
      const [rows] = await db.execute<RowDataPacket[]>(before, [id, id]);
      read.set(id, { now, before: rows[0] ? String(rows[0]["id"]) : null });
    });
  }, 120_000);

  afterAll(async () => {
    if (db) {
      await db.rollback();
      await db.end();
    }
  });

  const get = (id: string) => {
    const found = read.get(id);
    if (!found) throw new Error(`Not read: ${id}`);
    return found;
  };

  it("says of every lesson the same as before: in a course or not, and whether it needs a plan", () => {
    for (const { id, marking, shape } of lessons) {
      const { now, before: was } = get(id);
      const inCourse = withAddress(shape).length > 0;
      expect([id, now.courseLinked]).toEqual([id, inCourse]);
      // The statement before took one course. Now any course with an address counts.
      if (was !== "nameless") expect([id, inCourse]).toEqual([id, was !== null]);
      expect([id, lessonRequiresAccess(now)]).toEqual([
        id,
        markings[marking][inCourse ? "inCourse" : "alone"],
      ]);
    }
  });

  it("needs a plan for a lesson in a course, whether another course without an address comes first", () => {
    const pairs: Shape[] = [
      [
        ["big", "removed"],
        ["nameless", "second"],
      ],
      [
        ["nameless", "removed"],
        ["big", "second"],
      ],
      [
        ["nameless", "first"],
        ["big", "second"],
      ],
    ];
    for (const shape of pairs) {
      const { now } = get(lesson("unmarked", shape));
      expect([shape, now.courseLinked, lessonRequiresAccess(now)]).toEqual([shape, true, true]);
    }
  });

  it("asks for the same course as before, unless that one let the lesson go or is unlisted", () => {
    const moved = { removed: 0, unlisted: 0, same: 0 };
    for (const { id, shape } of lessons) {
      const { now, before: was } = get(id);
      const home = homeOf(shape);
      expect([id, now.parentCourseId]).toEqual([id, home]);
      const kept = published(shape).flatMap(([into, way]) => (ways[way].removed ? [] : [into]));
      expect([id, now.parentCourseLegacyRailsPlaylistId]).toEqual([
        id,
        home && kept.includes(home) ? courses[home].playlist : null,
      ]);
      expect([id, now.coursePlaylistIds.toSorted((a, b) => a - b)]).toEqual([
        id,
        kept.map((into) => courses[into].playlist).toSorted((a, b) => a - b),
      ]);
      expect(now.canonicalPath).toBe(home && home !== "nameless" ? `/${home}/${id}` : `/${id}`);
      if (home === was || (home?.startsWith("twin") && was?.startsWith("twin"))) {
        moved.same += 1;
        continue;
      }
      // Only these two reasons may give a lesson another home.
      const link = shape.find(([into]) => into === was);
      const lost = link !== undefined && ways[link[1]].removed;
      if (was === "nameless") continue;
      expect([id, lost || was === "quiet"]).toEqual([id, true]);
      moved[lost ? "removed" : "unlisted"] += 1;
    }
    expect(Math.min(moved.removed, moved.unlisted, moved.same)).toBeGreaterThan(50);
  });

  it("decides between two courses that are equal by their id", () => {
    const id = lesson("pro", [
      ["twin-b", "first"],
      ["twin-a", "first"],
    ]);
    expect(get(id).now.parentCourseId).toBe("twin-a");
  });

  it("links to the same course from lists, search and the profile", async () => {
    const found = await parentCourseRouteContextsForLessonIds(
      await (await import("../../src/db/local-docker")).createLocalMysqlConnection(),
      lessons.map(({ id }) => id),
    );
    for (const { id, shape } of lessons) {
      const home = homeOf(shape);
      const kept = withAddress(shape).some(([, way]) => !ways[way].removed);
      expect([id, found.get(id)?.slug ?? null]).toEqual([id, kept ? home : null]);
    }
  });

  it("lists every lesson once in the sitemap, where its own address leads", async () => {
    const listed = (await getEggheadSitemapEntriesUncached()).map(({ url }) =>
      url.replace("https://egghead.io", ""),
    );
    for (const { id, shape } of lessons) {
      const links = published(shape);
      const kept = withAddress(shape).some(([, way]) => !ways[way].removed);
      const own = listed.filter((path) => path.split("/").at(-1) === id);
      expect([id, own]).toEqual([
        id,
        kept || links.length === 0 ? [get(id).now.canonicalPath] : [],
      ]);
    }
  });

  describe("a paid lesson in two courses", () => {
    const id = lesson("pro", [
      ["big", "second"],
      ["small", "first"],
    ]);
    const params = (slug: Course) => ({ params: Promise.resolve({ slug, entry: id }) });

    it.each(["big", "small"] as const)(
      "keeps the course in the address on its page: %s",
      async (here) => {
        const page = await Page(params(here));
        if (!isValidElement<{ lesson: LessonForPage }>(page)) throw new Error("Expected a page");
        expect(page.props.lesson).toMatchObject({
          id,
          parentCourseSlug: here,
          parentCourseLegacyRailsPlaylistId: courses[here].playlist,
          coursePlaylistIds: [courses.small.playlist, courses.big.playlist],
          canonicalPath: `/${here}/${id}`,
        });
        expect(lessonRequiresAccess(page.props.lesson)).toBe(true);
      },
    );

    it("names the same original on both pages", async () => {
      const heads = [
        await generateMetadata(params("big")),
        await generateMetadata(params("small")),
      ];
      const original = `https://egghead.io/small/${id}`;
      expect(heads.map((head) => head.alternates?.canonical)).toEqual([original, original]);
      expect(heads.map((head) => head.openGraph?.url)).toEqual([original, original]);
    });
  });
});
