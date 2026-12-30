import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import mysql, { type Pool } from "mysql2/promise";
import Typesense from "typesense";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { refreshPostInTypeSense, upsertPostToTypeSense } from "../../src/lib/typesense/post";
import { PostSchema } from "../../src/lib/posts";
import { REPLACED_LESSONS } from "../../../web/src/routing/replaced-lessons";
import { searchResultFromLegacyDocument } from "../../../web/src/content/search";
import { fakeTypesenseServer } from "./fake-typesense-server";

/**
 * `pnpm search:check` as a person runs it, on rows in MySQL and an index over the wire:
 * one page for each thing that can be wrong, and what a save in the builder does next.
 */

// Opt in with SEARCH_CHECK_MYSQL_TEST_URL pointing at an empty local *_test schema.
const mysqlUrl = process.env["SEARCH_CHECK_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("SEARCH_CHECK_MYSQL_TEST_URL must point to a local *_test database");
}
// A real server instead of the stand-in, by hand: with an empty collection `content_test`.
const realUrl = process.env["SEARCH_CHECK_TYPESENSE_TEST_URL"];

const wires = vi.hoisted(() => {
  // Read while modules load.
  process.env["NEXT_PUBLIC_APP_NAME"] = "egghead";
  process.env["SKIP_ENV_VALIDATION"] = "1";
  process.env["DATABASE_URL"] ??= "mysql://nobody@127.0.0.1:1/none_test";
  if (process.env["SEARCH_CHECK_MYSQL_TEST_URL"])
    process.env["DATABASE_URL"] = process.env["SEARCH_CHECK_MYSQL_TEST_URL"];
  return { url: "" };
});
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (read: unknown) => read }));
vi.mock("@/lib/utils/logger", () => ({ logger: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/egghead", () => ({ getEggheadResource: vi.fn(), getEggheadUserProfile: vi.fn() }));
// The builder's own save, with the tool's connection and the same index.
vi.mock("@/db", async () => ({
  ...(await import("../../scripts/search-check/db")),
  courseBuilderAdapter: {},
}));
const client = () => {
  const { hostname: host, port } = new URL(wires.url);
  return new Typesense.Client({
    nodes: [{ host, port: Number(port), protocol: "http" }],
    apiKey: "try-only",
    connectionTimeoutSeconds: 5,
    numRetries: 0,
  });
};
vi.mock("@/lib/typesense/client", () => ({
  getTypesenseCollectionName: () => "content_test",
  createTypesenseClient: () => client(),
}));

type Fields = Record<string, unknown>;
type Entry = Fields & { id: string };
type Index = Pick<Awaited<ReturnType<typeof fakeTypesenseServer>>, "url" | "put" | "all" | "close">;

/** The same three things on a real server. */
async function realIndex(url: string): Promise<Index> {
  wires.url = url;
  const documents = () => client().collections("content_test").documents();
  const all = async () => {
    const entries: Entry[] = (await documents().export())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return new Map(entries.map((entry) => [entry.id, entry]));
  };
  const ids = [...(await all()).keys()];
  if (ids.length) await documents().delete({ filter_by: `id:=[${ids.map((id) => `\`${id}\``)}]` });
  return { url, all, put: async (entry) => void (await documents().upsert(entry)), close: async () => {} };
}

let pool: Pool;
let index: Index;
let fake: Awaited<ReturnType<typeof fakeTypesenseServer>> | undefined;
let folder: string;

const WHEN = "2026-03-02 10:00:00";
async function page(id: string, type: string, fields: Fields, slug = `slug-of-${id}`) {
  await pool.query(
    "INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt, updatedAt) VALUES (?, ?, 'maker', ?, ?, ?)",
    [
      id,
      type,
      JSON.stringify({
        title: `Title of ${id}`,
        slug,
        state: "published",
        visibility: "public",
        ...fields,
      }),
      WHEN,
      WHEN,
    ],
  );
}
const change = (id: string, fields: Fields) =>
  pool.query("UPDATE egghead_ContentResource SET fields = JSON_MERGE_PATCH(fields, ?) WHERE id = ?", [
    JSON.stringify(fields),
    id,
  ]);
const credit = (contentId: string, userId: string) =>
  pool.query(
    "INSERT INTO egghead_ContentContribution (id, contentId, userId, contributionTypeId) VALUES (?, ?, ?, 'instructor')",
    [`${contentId}-${userId}`, contentId, userId],
  );
const link = (parent: string, child: string, position = 0) =>
  pool.query(
    "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES (?, ?, ?)",
    [parent, child, position],
  );
const topic = (id: string, tag: string, position = 0) =>
  pool.query(
    "INSERT INTO egghead_ContentResourceTag (contentResourceId, tagId, position) VALUES (?, ?, ?)",
    [id, tag, position],
  );

/** As the old site wrote one: seconds, its own words, and no text. */
const oldEntry = (id: string, slug: string, more: Fields = {}): Entry => ({
  id,
  type: id.startsWith("playlist") ? "playlist" : "lesson",
  title: "Old title",
  name: "Old title",
  slug,
  path: `/lessons/${slug}`,
  summary: "Old words",
  _tags: ["react"],
  primary_tag: { name: "react", label: "React" },
  access_state: "pro",
  instructor_name: "Zoe Teacher",
  instructor: {
    slug: "zoe",
    user_id: 626,
    name: "Zoe Teacher",
    avatar_url: "https://example.invalid/zoe.png",
  },
  instructor_avatar_url: "https://example.invalid/zoe-old.png",
  duration: 90,
  published_at_timestamp: 1_500_000_000,
  updated_at_timestamp: 1_600_000_000,
  ...more,
});
/** The row that says the same. */
const same = { title: "Old title", description: "Old words", isProContent: true };

const script = fileURLToPath(new URL("../../scripts/search-check.ts", import.meta.url));
const root = fileURLToPath(new URL("../..", import.meta.url));
async function check(...args: string[]) {
  type Result = {
    code: number;
    out: string;
    counts: Record<string, number>;
    marks: Record<string, string>;
  };
  return new Promise<Result>((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", script, ...args],
      {
        cwd: root,
        env: {
          PATH: process.env["PATH"],
          TSX_TSCONFIG_PATH: join(root, "tsconfig.search-check.json"),
          SKIP_ENV_VALIDATION: "1",
          NODE_ENV: "test",
          NEXT_PUBLIC_APP_NAME: "egghead",
          DATABASE_URL: mysqlUrl,
          TYPESENSE_URL: index.url,
          TYPESENSE_COLLECTION_NAME: "content_test",
          TYPESENSE_WRITE_API_KEY: "try-only",
        },
      },
      (error, stdout, stderr) => {
        const counts = Object.fromEntries(
          [...stdout.matchAll(/^ *(\d+) {2,}(.+)$/gm)].map(([, n, name]) => [name?.trim(), Number(n)]),
        );
        const marks = Object.fromEntries(
          [...stdout.matchAll(/^ +with --(\w+) (\S+)$/gm)].map(([, name, mark]) => [name, mark]),
        );
        const code = typeof error?.code === "number" ? error.code : 0;
        resolve({ code, out: stdout + stderr, counts, marks });
      },
    );
  });
}
const file = (name: string) => join(folder, name);
/** One look, and then the action with what that one said. */
async function act(action: string, save = action) {
  const { marks } = await check();
  return check("--save", file(save), `--${action}`, marks[action] ?? "none");
}
const linesOf = (name: string): Fields[] =>
  readFileSync(file(name), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const entry = async (id: string) => {
  const found = (await index.all()).get(id);
  if (!found) throw new Error(`${id} isn't in search`);
  return found;
};
const idsNow = async () => [...(await index.all()).keys()].toSorted();
/** What a visitor gets for it on /q. */
const shown = async (id: string) => {
  const found = await entry(id);
  const { title, slug, path, type } = found;
  return searchResultFromLegacyDocument({
    ...found,
    title: String(title),
    slug: String(slug),
    path: String(path),
    type: String(type),
  });
};
async function savedPost(id: string) {
  const [[row]] = await pool.query<mysql.RowDataPacket[]>(
    "SELECT * FROM egghead_ContentResource WHERE id = ?",
    [id],
  );
  return PostSchema.parse({ ...row, resources: [] });
}

describe.skipIf(!mysqlUrl)("search:check", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 2, multipleStatements: true });
    await pool.query(readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8"));
    await pool.query("INSERT INTO egghead_User (id, name, email) VALUES ?", [
      [
        ["maker", "Row Maker", "maker@example.invalid"],
        ["ada", "Ada Teacher", "ada@example.invalid"],
        ["zoe", "Zoe Teacher", "zoe@example.invalid"],
        ["ben", "Benjamin Teacher", "ben@example.invalid"],
        ["cole", "Cole Teacher", "cole@example.invalid"],
      ],
    ]);
    await pool.query(
      "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES ?",
      [
        [
          ["ben", "oauth", "egghead", "616"],
          ["cole", "oauth", "egghead", "717"],
          // The same number, but somewhere else.
          ["cole", "oauth", "github", "626"],
        ],
      ],
    );
    await pool.query("INSERT INTO egghead_ContributionType (id, slug, name) VALUES (?, ?, ?)", [
      "instructor",
      "instructor",
      "instructor",
    ]);
    await pool.query("INSERT INTO egghead_Tag (id, type, fields) VALUES ?", [
      [
        ["react", "react"],
        ["css", "css"],
      ].map(([id, name]) => [
        id,
        "topic",
        JSON.stringify({ id: 1, name, slug: name, label: name, description: null }),
      ]),
    ]);
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    vi.stubEnv("BUILDER_CB_INDEX", "true");
    vi.stubEnv("BUILDER_CB_POSTS", "true");
    folder = mkdtempSync(join(tmpdir(), "search-check-"));
    fake = realUrl ? undefined : await fakeTypesenseServer("content_test");
    index = fake ?? (await realIndex(realUrl ?? ""));
    wires.url = index.url;
    for (const table of [
      "ContentResource",
      "ContentResourceResource",
      "ContentContribution",
      "ContentResourceTag",
    ])
      await pool.query(`DELETE FROM egghead_${table}`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await index.close();
    rmSync(folder, { recursive: true });
  });

  /** One page for each thing that can be, right or wrong. */
  async function everything() {
    // Right as it is: a post of the builder's, and an imported lesson with the old site's
    // topics and words, about which our record says nothing.
    await page("post_right", "post", { postType: "lesson", eggheadLessonId: 10, access: "pro" });
    await refreshPostInTypeSense("post_right");
    await page("quiet", "lesson", { ...same, description: "", legacyRailsId: 11 }, "quiet");
    await index.put(oldEntry("lesson_11", "quiet"));

    // Everything about this one has changed, also the way to its page.
    await page("course", "course", { title: "The course", legacyRailsPlaylistId: 30 }, "the-course");
    await index.put(
      oldEntry("playlist_30", "the-course", { title: "The course", name: "The course" }),
    );
    await page(
      "changed",
      "lesson",
      { description: "New words", body: "Text.", freeForever: true, primaryTagId: "css", legacyRailsLessonId: 12 },
      "changed-since",
    );
    await credit("changed", "ada");
    await topic("changed", "css");
    await topic("changed", "react", 1);
    await link("course", "changed");
    await index.put(oldEntry("lesson_12", "changed"));
    // Others of Ada's. Only the second one has the address of her feed, and her picture.
    await page("adas-too", "lesson", { ...same, legacyRailsId: 9 }, "adas-too");
    await credit("adas-too", "ada");
    await index.put(
      oldEntry("lesson_9", "adas-too", {
        instructor_name: "Ada Teacher",
        instructor: { name: "Ada Teacher" },
      }),
    );
    await page("adas", "lesson", { ...same, legacyRailsId: 13 }, "adas");
    await credit("adas", "ada");
    const ada = { slug: "ada", name: "Ada Teacher", avatar_url: "https://example.invalid/ada.png" };
    await index.put(
      oldEntry("lesson_13", "adas", {
        instructor_name: "Ada Teacher",
        instructor: ada,
        instructor_avatar_url: "https://example.invalid/ada-old.png",
      }),
    );
    // Retired: it keeps its page and its entry.
    await page("retired", "lesson", { ...same, title: "New title", state: "retired", legacyRailsId: 14 }, "retired");
    await index.put(oldEntry("lesson_14", "retired"));
    // A tip has its number, and its entry too. This one is still its own.
    await page("post_tip36", "post", { ...same, postType: "tip", eggheadLessonId: 36, access: "pro" }, "a-tip");
    await index.put(oldEntry("36", "a-tip", { type: "tip" }));
    await page("before-tip", "lesson", { ...same, title: "New title", state: "retired", legacyRailsId: 36 }, "before-tip");
    // It names nobody, so whoever we have takes nothing from anybody.
    await credit("before-tip", "cole");
    const nobody = { instructor_name: undefined, instructor: undefined, instructor_avatar_url: undefined };
    await index.put(oldEntry("lesson_36", "before-tip", nobody));
    // The same person, by another name now: it's the same account.
    await page("renamed", "lesson", { ...same, legacyRailsId: 16 }, "renamed");
    await credit("renamed", "ben");
    await index.put(
      oldEntry("lesson_16", "renamed", {
        instructor_name: "Ben Teacher",
        instructor: { slug: "ben", user_id: 616, full_name: "Ben Teacher" },
      }),
    );
    // Imported twice. The page shows the one in the course, although that one is retired.
    const twins = { ...same, legacyRailsId: 15 };
    await page("twin", "lesson", { ...twins, title: "Not this" }, "twin");
    await page("z-twin", "lesson", { ...twins, state: "retired" }, "twin");
    await link("course", "z-twin", 1);
    await index.put(
      oldEntry("lesson_15", "twin", {
        belongs_to_resource_title: "The course",
        belongs_to_resource_slug: "the-course",
      }),
    );
    // It names somebody else, and nothing says that it's Cole by an earlier name.
    await page("coles", "lesson", { ...same, legacyRailsId: 17 }, "coles");
    await credit("coles", "cole");
    await index.put(oldEntry("lesson_17", "coles"));
    // The old site's address isn't a page any more.
    await page(
      "solid",
      "course",
      { title: "Old title", description: "Old words", access: "pro", legacyRailsPlaylistId: 999 },
      "get-started-with-solidstart-e883d6d9",
    );
    // In search twice, and a save in the builder would take the old one out.
    await page("post_two", "post", { ...same, postType: "lesson", eggheadLessonId: 29, access: "pro" });
    await credit("post_two", "zoe");
    await refreshPostInTypeSense("post_two");
    await index.put(oldEntry("lesson_29", "slug-of-post_two"));
    await index.put(oldEntry("13721", "getting-started-with-solidstart-e883d6d9", { type: "playlist" }));

    // Missing.
    await page("rails-lesson-20", "lesson", { description: "Words", isProContent: true, legacyRailsLessonId: 20 }, "missing");
    await credit("rails-lesson-20", "zoe");
    await page("rails-lesson-19", "lesson", { legacyRailsLessonId: 19 });
    await page("post_new", "post", { postType: "lesson", eggheadLessonId: 21, access: "pro", body: "Text." });
    // Its number is a lesson's too, and that one's entry is another matter.
    await page("ten", "course", { legacyRailsId: 10 }, "ten");
    await page("unlisted", "lesson", { visibility: "unlisted", legacyRailsLessonId: 22 });
    // The page shows the one in the course, so it's unlisted, whatever the other one says.
    await page("veiled", "lesson", { visibility: "unlisted", legacyRailsId: 28 }, "veiled");
    await page("behind", "lesson", { legacyRailsId: 28 }, "veiled");
    await link("course", "veiled", 2);
    await page("second-mark", "lesson", { visibilityState: "unlisted", legacyRailsLessonId: 23 });
    await page("post_talked", "post", { postType: "podcast" });
    await page("untitled", "lesson", { title: "", legacyRailsLessonId: 24 });

    // Never again: copies of courses, a double lesson, one that was recorded again.
    const copy = "css-fundamentals";
    await page("copy", "course", { legacyRailsPlaylistId: 40 }, copy);
    await index.put(oldEntry("playlist_40", copy));
    const full = { ...same, access: "pro", legacyRailsPlaylistId: 43 };
    await page("full", "course", full, "css-fundamentals-238ce697");
    await index.put(oldEntry("playlist_43", "css-fundamentals-238ce697"));
    await page("copy-2", "course", { legacyRailsPlaylistId: 41 }, "thinking-reactively-with-rxjs-resource");
    await page("a-try", "course", { legacyRailsPlaylistId: 42 }, "another-course~kyb1h");
    await page("double", "lesson", { legacyRailsLessonId: 25 }, "install-mock-service-worker-msw-fefi6");
    await index.put(oldEntry("lesson_5170", "egghead-an-introduction-to-faunadb"));
    // Its address leads to a tip with the same number. Search on the site has no tips.
    const [[older, newer] = ["", ""]] = REPLACED_LESSONS;
    await page("post_tip34", "post", { ...same, postType: "tip", eggheadLessonId: 34, access: "pro" }, newer.slice(1));
    await index.put(oldEntry("34", newer.slice(1), { type: "tip" }));
    await page("older-34", "lesson", { ...same, state: "retired", legacyRailsId: 34 }, older);
    await index.put(oldEntry("lesson_34", older));
    // And pages that are unlisted by now.
    await page("hidden", "lesson", { ...same, visibility: "unlisted", legacyRailsId: 27 }, "hidden");
    await index.put(oldEntry("lesson_27", "hidden"));

    // For a person to look at.
    await index.put(oldEntry("lesson_123", "no-row"));
    await index.put(oldEntry("lesson_10", "slug-of-post_right-once"));
    await page("draft", "lesson", { state: "draft", legacyRailsId: 26 }, "draft");
    await index.put(oldEntry("lesson_26", "draft"));
    // This copy is all that search has of the course.
    await index.put(oldEntry("playlist_41", "thinking-reactively-with-rxjs-resource"));
    // Unlisted by the second mark only, and one whose page shows another row.
    await page("hidden-2", "lesson", { ...same, visibilityState: "unlisted", legacyRailsId: 31 }, "hidden-2");
    await index.put(oldEntry("lesson_31", "hidden-2"));
    await page("numbered", "lesson", { ...same, visibility: "unlisted", legacyRailsId: 32 }, "shared");
    await page("in-front", "lesson", same, "shared");
    await link("course", "in-front", 3);
    await index.put(oldEntry("lesson_32", "shared"));
    // Their number is one row's, and their address leads to another: to one that is
    // listed, to one that comes first, and to a tip.
    await page("moved", "lesson", { ...same, visibility: "unlisted", legacyRailsId: 44 }, "moved-to");
    await page("still-there", "lesson", same, "left-behind");
    await index.put(oldEntry("lesson_44", "left-behind"));
    await page("by-number", "lesson", { ...same, title: "Not this", legacyRailsId: 45 }, "one-address");
    await page("before-it", "lesson", same, "one-address");
    await link("course", "before-it", 4);
    await index.put(oldEntry("lesson_45", "one-address"));
    await page("post_tip48", "post", { ...same, postType: "tip", eggheadLessonId: 48, access: "pro" }, "tip-there");
    await index.put(oldEntry("48", "tip-there", { type: "tip" }));
    await page("gone-48", "lesson", { ...same, title: "Not this", state: "retired", legacyRailsId: 48 }, "gone-48");
    await index.put(oldEntry("lesson_48", "tip-there"));
    // Its address is gone, and the page of its number's row shows another one.
    await page("behind-49", "lesson", { ...same, visibility: "unlisted", legacyRailsId: 49 }, "now-here");
    await page("front-49", "lesson", same, "now-here");
    await link("course", "front-49", 6);
    await index.put(oldEntry("lesson_49", "was-here"));
    // At its address is a page nobody can open: then its number is right.
    await page("closed-50", "lesson", { ...same, state: "draft" }, "closed-there");
    await page("open-50", "lesson", { ...same, legacyRailsId: 50 }, "open-here");
    await index.put(oldEntry("lesson_50", "closed-there"));
    // Two rows of a page, and each has an entry.
    for (const n of [46, 47]) {
      await page(`row-${n}`, "lesson", { ...same, legacyRailsId: n }, "two-rows");
    }
    await link("course", "row-47", 5);
    await index.put(oldEntry("lesson_46", "two-rows"));
    await index.put(
      oldEntry("lesson_47", "two-rows", {
        belongs_to_resource_title: "The course",
        belongs_to_resource_slug: "the-course",
      }),
    );
    // A course twice: that's not the builder's own beside the old one.
    await index.put(oldEntry("30", "the-course", { type: "playlist", title: "The course", name: "The course" }));
  }

  it("counts each thing, and writes nothing", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await check("--list", file("list"));
    expect(code).toBe(0);
    expect(await index.all()).toEqual(before);
    expect(counts).toEqual({
      "entries in search": 36,
      "pages in the database": 49,
      "to add": 4,
      "to correct": 5,
      title: 3,
      description: 1,
      topics: 1,
      "main topic": 1,
      teacher: 3,
      course: 1,
      "free mark": 1,
      address: 1,
      "to remove": 3,
      "not wanted": 2,
      "its page is unlisted": 1,
      "has no row, a person decides": 1,
      "is a copy, and the full one isn't in search": 1,
      "is there a second time": 4,
      "its address shows another row": 6,
      "forwards to a tip": 1,
      "names another teacher than our record, a person decides": 1,
      "has a page that doesn't open": 1,
      "is unlisted now": 1,
      "is missing, of a kind this leaves alone": 1,
      "is missing, and a copy": 2,
      "is unlisted by its second mark only": 2,
      "has a row that can't be read": 1,
      "is missing, and another one goes to its place": 0,
    });
    const list = linesOf("list");
    const named = (action: string) =>
      list.filter((line) => line["action"] === action).map((line) => line["id"]);
    expect(named("add").toSorted()).toEqual(["19", "20", "21", "playlist_10"]);
    expect(named("correct").toSorted()).toEqual(["13721", "lesson_12", "lesson_14", "lesson_16", "lesson_36"]);
    expect(named("remove").toSorted()).toEqual(["lesson_27", "lesson_5170", "playlist_40"]);
    expect(named("none").toSorted()).toEqual(
      [
        "lesson_123",
        "lesson_10",
        "lesson_17",
        "lesson_26",
        "lesson_29",
        "lesson_31",
        "lesson_32",
        "lesson_34",
        "lesson_44",
        "lesson_45",
        // Both a second one, and of a row its page doesn't show.
        "lesson_46",
        "lesson_46",
        "lesson_48",
        "lesson_49",
        "playlist_30",
        "playlist_41",
        "post_talked",
        "a-try",
        "double",
        "second-mark",
        "hidden-2",
        "untitled",
      ].toSorted(),
    );
    // Who can watch what is private until it's looked at.
    expect(statSync(file("list")).mode & 0o777).toBe(0o600);
  });

  it("adds what's missing, and a save in the builder then changes nothing", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await act("add");
    expect(code).toBe(0);
    expect(counts["written"]).toBe(4);
    expect(await idsNow()).toEqual([...before.keys(), "19", "20", "21", "playlist_10"].toSorted());
    for (const [id, old] of before) expect(await entry(id)).toEqual(old);
    expect(await shown("20")).toMatchObject({
      href: "/missing",
      title: "Title of rails-lesson-20",
      description: "Words",
      instructor: { name: "Zoe Teacher" },
      free: false,
    });
    // Nobody is recorded as its teacher. Whoever ran the import isn't one.
    expect((await shown("19"))?.instructor).toBeNull();
    // The lesson with its number is another one, so nothing of that is in it.
    expect(await entry("playlist_10")).toMatchObject({ title: "Title of ten", slug: "ten" });
    expect(await entry("playlist_10")).not.toHaveProperty("duration");
    expect(await entry("playlist_10")).not.toHaveProperty("published_at_timestamp");
    // An imported lesson isn't new: it doesn't come before what a teacher just saved.
    expect(await entry("20")).toMatchObject({ updated_at_timestamp: Date.parse(`${WHEN}Z`) / 1000 });
    expect(await entry("21")).toMatchObject({ updated_at_timestamp: Date.parse(`${WHEN}Z`) });

    const added = await index.all();
    await refreshPostInTypeSense("post_new");
    expect(await index.all()).toEqual(added);
    expect((await check()).counts).toMatchObject({ "to add": 0, "to correct": 5, "to remove": 3 });
  });

  it("corrects what changed, and nothing of which our record is empty", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await act("correct");
    expect(code).toBe(0);
    expect(counts["written"]).toBe(5);
    expect(await entry("lesson_12")).toEqual({
      ...before.get("lesson_12"),
      title: "Title of changed",
      name: "Title of changed",
      summary: "New words",
      _tags: ["css", "react"],
      primary_tag: expect.objectContaining({ fields: expect.objectContaining({ name: "css" }) }),
      instructor_name: "Ada Teacher",
      instructor: { slug: "ada", name: "Ada Teacher", avatar_url: "https://example.invalid/ada.png" },
      instructor_avatar_url: "https://example.invalid/ada-old.png",
      belongs_to_resource_title: "The course",
      belongs_to_resource_slug: "the-course",
      resources: [{ id: "course", title: "The course", slug: "the-course" }],
      access_state: "free",
    });
    // Podcast apps know it by its address, and that one still leads there.
    expect(await shown("lesson_12")).toMatchObject({
      href: "/changed",
      free: true,
      course: { title: "The course" },
      instructor: { name: "Ada Teacher" },
    });
    // Their feed goes by the address, so that and the picture stay.
    expect(await entry("lesson_16")).toEqual({
      ...before.get("lesson_16"),
      instructor_name: "Benjamin Teacher",
      instructor: { slug: "ben", user_id: 616, full_name: "Benjamin Teacher" },
    });
    // It names somebody else, whose feed and picture stay theirs.
    expect(await entry("lesson_17")).toEqual(before.get("lesson_17"));
    expect(await entry("lesson_36")).toEqual({
      ...before.get("lesson_36"),
      title: "New title",
      name: "New title",
      instructor_name: "Cole Teacher",
      instructor: { name: "Cole Teacher" },
    });
    expect(await entry("lesson_14")).toEqual({
      ...before.get("lesson_14"),
      title: "New title",
      name: "New title",
    });
    expect((await shown("13721"))?.href).toBe("/get-started-with-solidstart-e883d6d9");
    for (const [id, old] of before)
      if (!["lesson_12", "lesson_14", "lesson_16", "lesson_36", "13721"].includes(id)) expect(await entry(id)).toEqual(old);
    expect((await check()).counts).toMatchObject({ "to add": 4, "to correct": 0, "to remove": 3 });
  });

  it("removes only what's on its list, and everything can be put back", async () => {
    await everything();
    const before = await index.all();
    for (const [action, n] of [
      ["remove", 3],
      ["add", 4],
      ["correct", 5],
    ] as const) {
      const { code, counts } = await act(action);
      expect([action, code, counts["written"]]).toEqual([action, 0, n]);
    }
    const ids = await idsNow();
    expect(ids).not.toContain("lesson_5170");
    expect(ids).not.toContain("playlist_40");
    expect(ids).not.toContain("lesson_27");
    for (const id of ["lesson_29", "lesson_34", "lesson_123", "lesson_10", "playlist_41", "lesson_31", "lesson_32"])
      expect(ids).toContain(id);
    expect((await check()).counts).toMatchObject({
      "to add": 0,
      "to correct": 0,
      "to remove": 0,
    });

    // The last one first. A second time changes nothing.
    for (const action of ["correct", "correct", "add", "remove"])
      expect((await check("--restore", file(action))).code).toBe(0);
    expect(await index.all()).toEqual(before);
    expect(linesOf("remove")).toHaveLength(before.size);
  });

  it("puts back nothing that a teacher saved since", async () => {
    await everything();
    await act("add", "one");
    await change("post_new", { title: "Saved since" });
    await refreshPostInTypeSense("post_new");
    const { counts } = await check("--restore", file("one"));
    expect(counts).toMatchObject({ written: 3, "saved by somebody since, left alone": 1 });
    expect(await idsNow()).not.toContain("20");
    expect(await entry("21")).toMatchObject({ title: "Saved since" });
  });

  it.each([
    ["another number", ["--save", "one", "--add", "3:00000000"], "it's 4:"],
    ["no number", ["--save", "one", "--correct", "all"], "needs what the run before said"],
    ["only the number", ["--save", "one", "--add", "4"], "needs what the run before said"],
    ["no file", ["--add", "4:00000000"], "needs --save"],
    ["a flag it doesn't know", ["--save", "one", "--ad", "4"], "Unknown option '--ad'"],
    ["two at once", ["--save", "one", "--add", "4:0", "--remove", "3:0"], "One action"],
    ["a flag beside restore", ["--save", "one", "--restore", "one"], "stands alone"],
  ])("writes nothing with %s", async (_, args, message) => {
    await everything();
    const before = await index.all();
    const { code, out } = await check(...args.map((arg) => (arg === "one" ? file("one") : arg)));
    expect([code, out]).toEqual([1, expect.stringContaining(message)]);
    expect(await index.all()).toEqual(before);
    expect(() => statSync(file("one"))).toThrow();
  });

  it("writes nothing when it's as many, but not the same ones", async () => {
    await everything();
    const before = await index.all();
    const { marks } = await check();
    await change("rails-lesson-20", { visibility: "unlisted" });
    await change("unlisted", { visibility: "public" });
    const { code, out } = await check("--save", file("one"), "--add", marks["add"] ?? "none");
    expect([code, out]).toEqual([1, expect.stringMatching(/, but it's 4:\w{8} now\. Nothing is written/)]);
    expect(await index.all()).toEqual(before);
  });

  it("writes nothing when others could read the copy, or when there is one by that name", async () => {
    await everything();
    const before = await index.all();
    chmodSync(folder, 0o755);
    expect((await act("add", "one")).out).toContain("Others can read");
    chmodSync(folder, 0o700);
    expect((await check("--save", file("one"))).code).toBe(0);
    expect((await act("add", "one")).code).toBe(1);
    expect(await index.all()).toEqual(before);
    // The copy holds every entry as it is.
    const copies = linesOf("one").map((line) => [line["id"], line] as const);
    expect(new Map(copies)).toEqual(before);
  });

  it("says No data when a side doesn't answer, or not in full", async () => {
    const nothing = async () => {
      const { code, out, counts } = await check("--save", file("one"), "--remove", "0:00000000");
      expect([code, out]).toEqual([1, expect.stringContaining("No data")]);
      expect(counts).toEqual({});
      expect(() => statSync(file("one"))).toThrow();
    };
    await nothing();
    await index.put(oldEntry("lesson_5170", "gone"));
    await nothing();
    await everything();
    if (!fake) return;
    fake.hooks.cut = true;
    await nothing();
    fake.hooks.cut = false;
    fake.hooks.down = true;
    await nothing();
  });

  // Only the stand-in can do that at the right moment.
  it("stops when an entry isn't as written", async () => {
    await everything();
    if (!fake) return;
    const { hooks, put } = fake;
    // Somebody's save lands right after ours.
    hooks.afterWrite = () => void put(oldEntry("20", "theirs"));
    const { code, out } = await act("add", "one");
    expect([code, out]).toEqual([1, expect.stringContaining("aren't as written")]);
    expect(out).toContain(`0 of 4 changes are confirmed`);
    expect(out).toContain(`--restore ${file("one")}`);
    // What did go in can still be taken back.
    hooks.afterWrite = () => {};
    const { counts } = await check("--restore", file("one"));
    expect(counts).toMatchObject({ written: 3, "saved by somebody since, left alone": 1 });
    expect(await idsNow()).not.toContain("21");
  });

  it("waits for servers that take a write over later", async () => {
    await everything();
    if (!fake) return;
    const { hooks, catchUp } = fake;
    let writes = 0;
    hooks.afterWrite = () => void writes++;
    // First nobody has it. Then two servers take turns, and each has only half of it.
    hooks.lag = (read, nth) => read < 2 || nth % 2 === read % 2;
    const before = await index.all();
    for (const action of ["add", "correct", "remove"]) {
      const { code, out, counts } = await act(action);
      expect([action, code, out]).toEqual([action, 0, expect.stringContaining("written")]);
      expect(counts["written"]).toBeGreaterThan(1);
      catchUp();
      const { counts: left } = await check();
      expect(left[`to ${action}`]).toBe(0);
    }
    expect(writes).toBe(3);
    for (const action of ["remove", "correct", "add"]) {
      expect((await check("--restore", file(action))).code).toBe(0);
      catchUp();
    }
    expect(writes).toBe(6);
    expect(await index.all()).toEqual(before);
  });

  it("stops when a server never has one of them, and doesn't write again", async () => {
    await everything();
    if (!fake) return;
    const { hooks } = fake;
    let writes = 0;
    hooks.afterWrite = () => void writes++;
    hooks.lag = (_, nth) => nth === 1;
    const { code, out } = await act("add", "one");
    expect(code).toBe(1);
    expect(out).toMatch(/Stopped halfway\. 1 entries aren't as written, also after 20 seconds\. .*: [^,]+\.$/m);
    expect(out).toContain("0 of 4 changes are confirmed");
    expect(writes).toBe(1);
  });

  it("puts nothing back that has changed, or that is there by another name", async () => {
    await everything();
    await act("remove");
    await change("hidden", { visibility: "public" });
    await index.put(oldEntry("somewhere-else", "egghead-an-introduction-to-faunadb"));
    const { code, counts } = await check("--restore", file("remove"));
    expect(code).toBe(0);
    expect(counts).toMatchObject({
      written: 1,
      "saved by somebody since, left alone": 1,
      "page changed since, left alone": 1,
    });
    const ids = await idsNow();
    expect(ids).toContain("playlist_40");
    expect(ids).not.toContain("lesson_27");
    expect(ids).not.toContain("lesson_5170");
  });

  it("takes back what it added, also when the page has changed since", async () => {
    await everything();
    const before = await index.all();
    expect(before.has("20")).toBe(false);
    const written = (await act("add")).counts["written"];
    expect(await idsNow()).toContain("20");
    await change("rails-lesson-20", { visibility: "unlisted" });
    const { counts } = await check("--restore", file("add"));
    expect(counts).toMatchObject({ written, "page changed since, left alone": 0 });
    expect(await index.all()).toEqual(before);
  });

  it("puts back both entries of a page, also in different blocks", async () => {
    for (let i = 200; i < 241; i++) {
      await page(`many-${i}`, "lesson", { ...same, visibility: "unlisted", legacyRailsId: i }, `many-${i}`);
      await index.put(oldEntry(`${i}`, `many-${i}`, { type: "lesson" }));
      await index.put(oldEntry(`lesson_${i}`, `many-${i}`));
    }
    const before = await index.all();
    expect((await act("remove")).counts["written"]).toBe(82);
    expect(await idsNow()).toEqual([]);
    expect((await check("--restore", file("remove"))).counts["written"]).toBe(82);
    expect(await index.all()).toEqual(before);
  });

  it("says how far it came when search stops answering", async () => {
    for (let i = 100; i < 145; i++) await page(`many-${i}`, "lesson", { legacyRailsId: i });
    await index.put(oldEntry("lesson_123", "slug-of-many-123"));
    if (!fake) return;
    const { hooks } = fake;
    let writes = 0;
    hooks.afterWrite = () => {
      hooks.down = ++writes === 2;
    };
    const { code, out } = await act("add", "one");
    expect(code).toBe(1);
    expect(out).toMatch(/Stopped halfway\. No data: \w+ 503/);
    expect(out).toContain("40 of 44 changes are confirmed. The next 4 may be in search or not.");
    hooks.down = false;
    expect((await check("--restore", file("one"))).counts).toMatchObject({ written: 44 });
    expect(await idsNow()).toEqual(["lesson_123"]);
  });

  it("looks again right before it adds: at the page, and under all its names", async () => {
    await everything();
    if (!fake) return;
    const { hooks, put } = fake;
    const happens = async () => {
      await change("rails-lesson-20", { visibility: "unlisted" });
      // Somebody's save, which went to another place.
      await put(oldEntry("lesson_21", "slug-of-post_new"));
    };
    let once: Promise<void> | undefined;
    // While it asks for the pages under all their names. Only the ids alone come later.
    hooks.beforeSearch = async (filter) => {
      if (!filter.startsWith("id:=")) await (once ??= happens());
    };
    const { code, counts } = await act("add");
    expect(code).toBe(0);
    expect(counts).toMatchObject({
      written: 2,
      "saved by somebody since, left alone": 1,
      "page changed since, left alone": 1,
    });
    const ids = await idsNow();
    expect(ids).not.toContain("20");
    expect(ids).not.toContain("21");
  });

  describe("a copy of a course", () => {
    const slug = "effective-runtime-type-checks-with-zod-49b531d9";
    it.each(["true", undefined])("stays out when it's saved, new mode: %s", async (mode) => {
      await page("post_copy", "post", { postType: "course", eggheadPlaylistId: 40 }, slug);
      await index.put(oldEntry("40", slug, { type: "playlist" }));
      vi.stubEnv("BUILDER_CB_INDEX", mode);
      vi.stubEnv("BUILDER_CB_POSTS", mode);
      await upsertPostToTypeSense(await savedPost("post_copy"), "publish");
      expect(await idsNow()).toEqual([]);
    });

    it("doesn't give its name to a lesson that is in the full course too", async () => {
      await page("copy", "course", {}, slug);
      await page("full", "course", { title: "The full one" }, "effective-runtime-type-checks-with-zod-22abf5f9");
      await page("post_lesson", "post", { postType: "lesson", access: "pro" });
      await link("copy", "post_lesson");
      await link("full", "post_lesson", 5);
      await refreshPostInTypeSense("post_lesson");
      expect(await shown("lesson")).toMatchObject({ course: { title: "The full one" } });
    });
  });
});
