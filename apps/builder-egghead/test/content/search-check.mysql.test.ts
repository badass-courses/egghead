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
  instructor: { slug: "zoe", name: "Zoe Teacher", avatar_url: "https://example.invalid/zoe.png" },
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
  return new Promise<{ code: number; out: string; counts: Record<string, number> }>((resolve) => {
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
        resolve({ code: typeof error?.code === "number" ? error.code : 0, out: stdout + stderr, counts });
      },
    );
  });
}
const file = (name: string) => join(folder, name);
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
    // Another one of Ada's, with her picture.
    await page("adas", "lesson", { ...same, legacyRailsId: 13 }, "adas");
    await credit("adas", "ada");
    const ada = { name: "Ada Teacher", avatar_url: "https://example.invalid/ada.png" };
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
    // The same person, by another name now.
    await page("renamed", "lesson", { ...same, legacyRailsId: 16 }, "renamed");
    await credit("renamed", "ben");
    await index.put(
      oldEntry("lesson_16", "renamed", {
        instructor_name: "Ben Teacher",
        instructor: { slug: "ben", full_name: "Ben Teacher" },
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
    // Nothing else of Cole's is in search, and it names somebody else.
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
    await index.put(oldEntry("13721", "getting-started-with-solidstart-e883d6d9", { type: "playlist" }));

    // Missing.
    await page("rails-lesson-20", "lesson", { description: "Words", isProContent: true, legacyRailsLessonId: 20 }, "missing");
    await credit("rails-lesson-20", "zoe");
    await page("rails-lesson-19", "lesson", { legacyRailsLessonId: 19 });
    await page("post_new", "post", { postType: "lesson", eggheadLessonId: 21, access: "pro", body: "Text." });
    await page("unlisted", "lesson", { visibility: "unlisted", legacyRailsLessonId: 22 });
    await page("second-mark", "lesson", { visibilityState: "unlisted", legacyRailsLessonId: 23 });
    await page("post_talked", "post", { postType: "podcast" });
    await page("untitled", "lesson", { title: "", legacyRailsLessonId: 24 });

    // Never again: copies of courses, a double lesson, one that was recorded again.
    const copy = "css-fundamentals";
    await page("copy", "course", { legacyRailsPlaylistId: 40 }, copy);
    await index.put(oldEntry("playlist_40", copy));
    await page("copy-2", "course", { legacyRailsPlaylistId: 41 }, "thinking-reactively-with-rxjs-resource");
    await page("a-try", "course", { legacyRailsPlaylistId: 42 }, "another-course~kyb1h");
    await page("double", "lesson", { legacyRailsLessonId: 25 }, "install-mock-service-worker-msw-fefi6");
    await index.put(oldEntry("lesson_5170", "egghead-an-introduction-to-faunadb"));

    // For a person to look at.
    await index.put(oldEntry("lesson_123", "no-row"));
    await index.put(oldEntry("lesson_10", "slug-of-post_right-once"));
    await page("draft", "lesson", { state: "draft", legacyRailsId: 26 }, "draft");
    await index.put(oldEntry("lesson_26", "draft"));
    await page("hidden", "lesson", { ...same, visibility: "unlisted", legacyRailsId: 27 }, "hidden");
    await index.put(oldEntry("lesson_27", "hidden"));
  }

  it("counts each thing, and writes nothing", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await check("--list", file("list"));
    expect(code).toBe(0);
    expect(await index.all()).toEqual(before);
    expect(counts).toEqual({
      "entries in search": 16,
      "pages in the database": 24,
      "to add": 3,
      "to correct": 5,
      title: 2,
      description: 1,
      topics: 1,
      "main topic": 1,
      teacher: 3,
      course: 1,
      "free mark": 1,
      address: 1,
      "to remove": 2,
      "has no row, a person decides": 1,
      "is there a second time": 1,
      "has a page that doesn't open": 1,
      "is unlisted now": 1,
      "is missing, of a kind this leaves alone": 1,
      "is missing, and a copy": 3,
      "is unlisted by its second mark only": 1,
      "has a row that can't be read": 1,
      "is missing, and another one goes to its place": 0,
    });
    const list = linesOf("list");
    const named = (action: string) =>
      list.filter((line) => line["action"] === action).map((line) => line["id"]);
    expect(named("add").toSorted()).toEqual(["19", "20", "21"]);
    expect(named("correct").toSorted()).toEqual(["13721", "lesson_12", "lesson_14", "lesson_16", "lesson_17"]);
    expect(named("remove").toSorted()).toEqual(["lesson_5170", "playlist_40"]);
    expect(named("none").toSorted()).toEqual(
      [
        "lesson_123",
        "lesson_10",
        "lesson_26",
        "lesson_27",
        "post_talked",
        "copy-2",
        "a-try",
        "double",
        "second-mark",
        "untitled",
      ].toSorted(),
    );
    // Who can watch what is private until it's looked at.
    expect(statSync(file("list")).mode & 0o777).toBe(0o600);
  });

  it("adds what's missing, and a save in the builder then changes nothing", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await check("--save", file("one"), "--add", "3");
    expect(code).toBe(0);
    expect(counts["written"]).toBe(3);
    expect(await idsNow()).toEqual([...before.keys(), "19", "20", "21"].toSorted());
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
    // An imported lesson isn't new: it doesn't come before what a teacher just saved.
    expect(await entry("20")).toMatchObject({ updated_at_timestamp: Date.parse(`${WHEN}Z`) / 1000 });
    expect(await entry("21")).toMatchObject({ updated_at_timestamp: Date.parse(`${WHEN}Z`) });

    const added = await index.all();
    await refreshPostInTypeSense("post_new");
    expect(await index.all()).toEqual(added);
    expect((await check()).counts).toMatchObject({ "to add": 0, "to correct": 5, "to remove": 2 });
  });

  it("corrects what changed, and nothing of which our record is empty", async () => {
    await everything();
    const before = await index.all();
    const { code, counts } = await check("--save", file("one"), "--correct", "5");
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
      instructor: { name: "Ada Teacher", avatar_url: "https://example.invalid/ada.png" },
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
      instructor: { slug: "ben", full_name: "Benjamin Teacher" },
    });
    // Neither the picture nor the feed of somebody else.
    const { instructor_avatar_url: _, ...kept }: Fields = before.get("lesson_17") ?? {};
    expect(await entry("lesson_17")).toEqual({
      ...kept,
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
      if (!["lesson_12", "lesson_14", "lesson_16", "lesson_17", "13721"].includes(id)) expect(await entry(id)).toEqual(old);
    expect((await check()).counts).toMatchObject({ "to add": 3, "to correct": 0, "to remove": 2 });
  });

  it("removes only what's on its list, and everything can be put back", async () => {
    await everything();
    const before = await index.all();
    for (const [action, n] of [
      ["remove", "2"],
      ["add", "3"],
      ["correct", "5"],
    ] as const) {
      const { code, counts } = await check("--save", file(action), `--${action}`, n);
      expect([action, code, counts["written"]]).toEqual([action, 0, Number(n)]);
    }
    const ids = await idsNow();
    expect(ids).not.toContain("lesson_5170");
    expect(ids).not.toContain("playlist_40");
    expect(ids).toContain("lesson_123");
    expect((await check()).counts).toMatchObject({ "to add": 0, "to correct": 0, "to remove": 0 });

    // The last one first. A second time changes nothing.
    for (const action of ["correct", "correct", "add", "remove"])
      expect((await check("--restore", file(action))).code).toBe(0);
    expect(await index.all()).toEqual(before);
    expect(linesOf("remove")).toHaveLength(before.size);
  });

  it("puts back nothing that a teacher saved since", async () => {
    await everything();
    await check("--save", file("one"), "--add", "3");
    await change("post_new", { title: "Saved since" });
    await refreshPostInTypeSense("post_new");
    const { counts } = await check("--restore", file("one"));
    expect(counts).toMatchObject({ written: 2, "saved by somebody since, left alone": 1 });
    expect(await idsNow()).not.toContain("20");
    expect(await entry("21")).toMatchObject({ title: "Saved since" });
  });

  it.each([
    ["another number", ["--save", "one", "--add", "2"], "it's 3 now"],
    ["no number", ["--save", "one", "--correct", "all"], "needs the number"],
    ["no file", ["--add", "3"], "needs --save"],
    ["a flag it doesn't know", ["--save", "one", "--ad", "3"], "Unknown option '--ad'"],
    ["two at once", ["--save", "one", "--add", "3", "--remove", "2"], "One action"],
    ["a flag beside restore", ["--save", "one", "--restore", "one"], "stands alone"],
  ])("writes nothing with %s", async (_, args, message) => {
    await everything();
    const before = await index.all();
    const { code, out } = await check(...args.map((arg) => (arg === "one" ? file("one") : arg)));
    expect([code, out]).toEqual([1, expect.stringContaining(message)]);
    expect(await index.all()).toEqual(before);
    expect(() => statSync(file("one"))).toThrow();
  });

  it("writes nothing when others could read the copy, or when there is one by that name", async () => {
    await everything();
    const before = await index.all();
    chmodSync(folder, 0o755);
    expect((await check("--save", file("one"), "--add", "3")).out).toContain("Others can read");
    chmodSync(folder, 0o700);
    expect((await check("--save", file("one"))).code).toBe(0);
    expect((await check("--save", file("one"), "--add", "3")).code).toBe(1);
    expect(await index.all()).toEqual(before);
    // The copy holds every entry as it is.
    const copies = linesOf("one").map((line) => [line["id"], line] as const);
    expect(new Map(copies)).toEqual(before);
  });

  it("says No data when a side doesn't answer, or not in full", async () => {
    const nothing = async () => {
      const { code, out, counts } = await check("--save", file("one"), "--remove", "0");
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
    const { code, out } = await check("--save", file("one"), "--add", "3");
    expect([code, out]).toEqual([1, expect.stringContaining("aren't as written")]);
    // What did go in can still be taken back.
    hooks.afterWrite = () => {};
    const { counts } = await check("--restore", file("one"));
    expect(counts).toMatchObject({ written: 2, "saved by somebody since, left alone": 1 });
    expect(await idsNow()).not.toContain("21");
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
