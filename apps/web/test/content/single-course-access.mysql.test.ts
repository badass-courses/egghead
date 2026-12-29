// MySQL 8.4. Runs in `pnpm listing:mysql-test`, on the same disposable database with the
// live schema, in one transaction, so no row stays.
//
// Somebody can have a single course and no membership. Every lesson in it opens for them,
// also at an address that belongs to another course with the same lesson. Only the session
// is made up here: addresses, lessons, purchases and the rule are read as on the site.
import mysql from "mysql2/promise";
import { isValidElement, type ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { entitlementGrantsAccess } from "../../src/access/evaluate";
import CoursePage from "../../src/app/[slug]/[entry]/page";
import EmbedPage from "../../src/app/lessons/[slug]/embed/page";
import { getLessonById, type LessonForPage } from "../../src/content/lesson";
import { LessonFactsExperience, LessonPlayerExperience } from "../../src/content/lesson-page";

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
let db: mysql.Connection;
const viewer = vi.hoisted((): { id: string | null; country: string | null } => ({
  id: null,
  country: null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(viewer.country ? { "x-vercel-ip-country": viewer.country } : {}),
}));
vi.mock("../../src/server/auth", () => ({
  auth: async () => (viewer.id ? { user: { id: viewer.id } } : null),
}));
vi.mock("../../src/content/lesson-progress-read", () => ({
  getLessonProgressSnapshot: async () => ({}),
}));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: db.query.bind(db),
    execute: db.execute.bind(db),
    end: async () => undefined,
  }),
}));

const playlists = {
  home: 101,
  second: 102,
  quiet: 103,
  draft: 104,
  left: 105,
  "part-left": 106,
  other: 107,
  gone: 108,
  "taken-out": 109,
} as const;
type Course = keyof typeof playlists;
const isCourse = (name: string): name is Course => Object.hasOwn(playlists, name);

/** Everybody has one purchase, of the course they are named after, unless it says more. */
const people = [
  { id: "home" },
  { id: "second" },
  { id: "quiet" },
  { id: "draft" },
  { id: "left" },
  { id: "part-left" },
  { id: "other" },
  { id: "gone" },
  { id: "taken-out" },
  { id: "india", course: "second", country: "IN" },
  {
    id: "two-countries",
    purchases: [
      ["home", "IN"],
      ["second", "DE"],
    ],
  },
  { id: "over", course: "second", expired: true },
  { id: "taken-back", course: "second", deleted: true },
  { id: "not-a-course", course: "second", sellableType: "Resource::Membership" },
  { id: "nothing", course: null },
  { id: "member", course: null, type: "egghead_membership_access" },
] as const;

const lessonRow = (slug: string) => [
  slug,
  "lesson",
  { slug, title: slug, isProContent: true, videoUrl: "https://video.example.invalid/a.m3u8" },
];

/** The lesson a page hands to its player. */
function playerLesson(node: ReactNode): LessonForPage {
  if (!isValidElement<{ player?: ReactNode; accessComponent?: ReactNode }>(node))
    throw new Error("Expected a page");
  const slot = node.props.player ?? node.props.accessComponent;
  if (!isValidElement<{ lesson: LessonForPage }>(slot)) throw new Error("Expected a player");
  return slot.props.lesson;
}
describe.skipIf(!testUrl)("a paid lesson for somebody with a single course", () => {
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
    vi.stubEnv("EGGHEAD_FREE_MODE", "0");
    db = await mysql.createConnection(url.toString());
    await db.beginTransaction();
    const course = (slug: string, fields = {}) => [
      slug,
      "course",
      {
        slug,
        title: slug,
        legacyRailsPlaylistId: isCourse(slug) ? playlists[slug] : null,
        ...fields,
      },
    ];
    const resources = [
      course("home"),
      course("second"),
      course("quiet", { visibility: "unlisted" }),
      course("draft", { state: "draft" }),
      course("left"),
      course("part-left"),
      course("other"),
      course("gone"),
      course("taken-out"),
      ["part", "section", {}],
      ["old-part", "section", {}],
      ["kept-part", "section", {}],
      lessonRow("shared"),
      lessonRow("only-second"),
      lessonRow("elsewhere"),
      lessonRow("alone"),
      lessonRow("let-go"),
    ];
    await db.query("INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES ?", [
      resources.map(([id, type, fields]) => [id, type, "owner", JSON.stringify(fields)]),
    ]);
    await db.query(
      "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position, deletedAt) VALUES ?",
      [
        [
          ["home", "shared", 0, null],
          // In a section of the second course, further back.
          ["second", "part", 3, null],
          ["part", "shared", 0, null],
          ["quiet", "shared", 4, null],
          ["draft", "shared", 5, null],
          ["left", "shared", 6, new Date()],
          ["part-left", "old-part", 7, new Date()],
          ["old-part", "shared", 0, null],
          // The section still stands in this course, without the lesson.
          ["taken-out", "kept-part", 9, null],
          ["kept-part", "shared", 0, new Date()],
          // The course itself is deleted.
          ["gone", "shared", 8, null],
          ["part", "only-second", 1, null],
          ["other", "elsewhere", 0, null],
          // It stood first in the one that let it go.
          ["left", "let-go", 0, new Date()],
          ["second", "let-go", 9, null],
        ],
      ],
    );
    await db.query("UPDATE egghead_ContentResource SET deletedAt = NOW() WHERE id = 'gone'");
    await db.query(
      "INSERT INTO egghead_Entitlement (id, entitlementType, sourceType, sourceId, userId, metadata, expiresAt, deletedAt) VALUES ?",
      [
        people.flatMap((person) => {
          const purchases: readonly (readonly [Course | null, string | null])[] =
            "purchases" in person
              ? person.purchases
              : [
                  [
                    "course" in person ? person.course : person.id,
                    "country" in person ? person.country : null,
                  ],
                ];
          const type = "type" in person ? person.type : "egghead_playlist_access";
          return purchases
            .filter(([has]) => has || "type" in person)
            .map(([has, country]) => [
              `has-${person.id}-${has}`,
              type,
              "made-up",
              `${person.id}-${has}`,
              person.id,
              JSON.stringify({
                status: "active",
                sellableId: has ? String(playlists[has]) : null,
                sellableType: "sellableType" in person ? person.sellableType : "Playlist",
                restrictedToCountry: country,
              }),
              "expired" in person ? new Date("2026-01-01") : null,
              "deleted" in person ? new Date("2026-01-01") : null,
            ]);
        }),
      ],
    );
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await db.rollback();
      await db.end();
    }
  });

  beforeEach(() => {
    viewer.country = null;
  });

  const places = {
    "in its home course": async () =>
      playerLesson(
        await CoursePage({ params: Promise.resolve({ slug: "home", entry: "shared" }) }),
      ),
    "in the second course": async () =>
      playerLesson(
        await CoursePage({ params: Promise.resolve({ slug: "second", entry: "shared" }) }),
      ),
    "in the player for other sites": async () =>
      playerLesson(await EmbedPage({ params: Promise.resolve({ slug: "shared" }) })),
  } as const;

  async function plays(who: string | null, lesson: LessonForPage) {
    viewer.id = who;
    const page = JSON.stringify(await LessonPlayerExperience({ lesson }), (_key, value: unknown) =>
      isValidElement(value) ? value.props : value,
    );
    // The address of the video is read only for somebody who may watch it.
    const open = page.includes("video.example.invalid");
    expect(page.includes('"gated"')).toBe(!open);
    // What stands under the video follows the same answer.
    const facts = await LessonFactsExperience({ lesson });
    expect(facts.props.accessReason.startsWith("denied")).toBe(!open);
    return open;
  }

  it.each(["in its home course", "in the second course", "in the player for other sites"] as const)(
    "opens %s for whoever has one of its courses, and nobody else",
    async (place) => {
      const lesson = await places[place]();
      expect(lesson.id).toBe("shared");
      const answers = new Map<string, boolean>();
      for (const { id } of people) answers.set(id, false);
      await people.reduce<Promise<unknown>>(
        (last, { id }) => last.then(async () => answers.set(id, await plays(id, lesson))),
        Promise.resolve(),
      );
      expect(Object.fromEntries(answers)).toEqual({
        home: true,
        second: true,
        // Not on any list, but its buyers have it.
        quiet: true,
        draft: false,
        // The lesson was taken out of these three.
        left: false,
        "part-left": false,
        "taken-out": false,
        other: false,
        gone: false,
        "two-countries": false,
        india: false,
        over: false,
        "taken-back": false,
        "not-a-course": false,
        nothing: false,
        member: true,
      });
      expect(await plays(null, lesson)).toBe(false);
    },
  );

  it.each([
    // Of the last one, home counts in India and the second course in Germany.
    ["IN", { india: true, "two-countries": true }, { india: true, "two-countries": false }],
    ["DE", { india: false, "two-countries": true }, { india: false, "two-countries": true }],
    ["US", { india: false, "two-countries": false }, { india: false, "two-countries": false }],
  ] as const)("keeps each purchase to its own country: %s", async (country, shared, onlySecond) => {
    viewer.country = country;
    const inBoth = await places["in its home course"]();
    const inSecond = await getLessonById("only-second");
    if (!inSecond) throw new Error("Missing lesson");
    expect({
      india: await plays("india", inBoth),
      "two-countries": await plays("two-countries", inBoth),
    }).toEqual(shared);
    expect({
      india: await plays("india", inSecond),
      "two-countries": await plays("two-countries", inSecond),
    }).toEqual(onlySecond);
  });

  it("opens no other lesson of a course they don't have", async () => {
    const inSecond = await getLessonById("only-second");
    if (!inSecond) throw new Error("Missing lesson");
    expect(await plays("home", inSecond)).toBe(false);
    expect(await plays("quiet", inSecond)).toBe(false);
    expect(await plays("second", inSecond)).toBe(true);
  });

  it("stays shut for a course that let the lesson go, even if it stood first there", async () => {
    const letGo = await getLessonById("let-go");
    if (!letGo) throw new Error("Missing lesson");
    expect(letGo.parentCourseId).toBe("second");
    expect(await plays("left", letGo)).toBe(false);
    expect(await plays("second", letGo)).toBe(true);
  });

  it("takes no number at all for a course", () => {
    const row = {
      entitlementType: "egghead_playlist_access",
      sellableId: "0",
      sellableType: "Playlist",
    };
    expect(entitlementGrantsAccess(row, { legacyRailsPlaylistId: 0 })).toBe(false);
    expect(entitlementGrantsAccess(row, { otherPlaylistIds: [0] })).toBe(false);
    expect(entitlementGrantsAccess(row, { legacyRailsPlaylistId: null })).toBe(false);
    const bought = { ...row, sellableId: "7" };
    expect(entitlementGrantsAccess(bought, { legacyRailsPlaylistId: "7" })).toBe(true);
    expect(
      entitlementGrantsAccess(bought, { legacyRailsPlaylistId: 0, otherPlaylistIds: [7] }),
    ).toBe(true);
  });

  it("opens no lesson that is in none of their courses", async () => {
    const elsewhere = await getLessonById("elsewhere");
    const alone = await getLessonById("alone");
    if (!elsewhere || !alone) throw new Error("Missing lesson");
    expect(alone.coursePlaylistIds).toEqual([]);
    expect(await plays("second", elsewhere)).toBe(false);
    expect(await plays("other", elsewhere)).toBe(true);
    expect(await plays("second", alone)).toBe(false);
    expect(await plays("member", alone)).toBe(true);
  });
});
