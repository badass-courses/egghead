import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PostSchema } from "../../src/lib/posts";
import { searchResultFromLegacyDocument } from "../../../web/src/content/search";

/** Indexing a post reads its legacy lesson or playlist from the database, never over HTTP. */
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  fetch: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  search: vi.fn(),
  credits: vi.fn(),
  profile: vi.fn(),
}));
// The conditions run on the rows, so a wrong one shows.
type Predicate = (row: Record<string, unknown>) => boolean;
vi.mock("drizzle-orm", async (original) => ({
  ...(await original<typeof import("drizzle-orm")>()),
  eq: (column: { name: string }, value: unknown) => (row: Record<string, unknown>) =>
    row[column.name] === value,
  isNull: (column: { name: string }) => (row: Record<string, unknown>) => row[column.name] == null,
  and:
    (...parts: Predicate[]) =>
    (row: Record<string, unknown>) =>
      parts.every((part) => part(row)),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/db", () => ({
  db: { query: { contentContributions: { findMany: mocks.credits } } },
  courseBuilderAdapter: {},
}));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));
vi.mock("@/lib/posts/read", () => ({ getPost: vi.fn(), getCoursesForPost: async () => [] }));
vi.mock("@/lib/egghead", async () => ({
  ...(await import("@/lib/egghead/resource")),
  getEggheadUserProfile: mocks.profile,
}));
vi.mock("@/lib/typesense/client", () => ({
  getTypesenseCollectionName: () => "lessons",
  createTypesenseClient: () => ({
    collections: () => ({
      retrieve: async () => ({}),
      documents: (id?: string) => ({
        upsert: mocks.upsert,
        search: mocks.search,
        delete: (query?: { filter_by: string }) => mocks.remove(id ?? query?.filter_by),
      }),
    }),
  }),
}));

const { removePostFromTypeSense, upsertPostToTypeSense } = await import("@/lib/typesense/post");

/** Its own id is a number too, so by that alone only kinds the old site didn't number like it. */
const OWN =
  "(id:=[`1`] && type:=[article, campaign, case-study, podcast, post, success-story]) || " +
  "(id:=[`post_1`] && type:=[article, campaign, case-study, podcast, post, success-story, lesson, playlist, talk, tip])";
const LESSON = 10;
const PLAYLIST = 20;
/** Without this, the driver reads the column as the server's local time. */
const AS_UTC = "published_at AT TIME ZONE 'UTC' AS published_at";
const published_at = new Date("2026-01-02T03:04:05Z");
type Row = { id: number; published_at: Date | null; state: string };
let tables: Record<string, Row[]> = {};

/** What is in search: the kind of every entry, by its id. */
const index = new Map<string, string>();
/** Who the entries name, by the same id. */
type Teacher = { instructor_name?: string; instructor?: unknown };
const teachers = new Map<string, Teacher>();
/** Who is recorded as what, for any post. */
let credits: Record<string, unknown>[] = [];
/** The entries a filter names, like Typesense does. */
const named = (filter: string) => {
  const parts = filter.split(" || ").map((part) => {
    const [, ids, kinds] = /^\(id:=\[(`[^\]]+`)\] && type:=\[([a-z, -]+)\]\)$/.exec(part) ?? [];
    if (!ids || !kinds) throw new Error(`can't read ${part}`);
    return { ids: ids.replaceAll("`", "").split(", "), kinds: kinds.split(", ") };
  });
  return [...index].flatMap(([id, kind]) =>
    parts.some((part) => part.ids.includes(id) && part.kinds.includes(kind)) ? [id] : [],
  );
};
const removeFrom = (filter: string) => {
  for (const id of named(filter)) index.delete(id);
};

const post = (fields: Record<string, unknown> = {}) =>
  PostSchema.parse({
    id: "post_1",
    type: "post",
    createdById: "owner",
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
    deletedAt: null,
    currentVersionId: null,
    organizationId: null,
    createdByOrganizationMembershipId: null,
    fields: {
      title: "A lesson",
      slug: "a-lesson~abc",
      body: "Body",
      state: "published",
      visibility: "public",
      access: "pro",
      postType: "lesson",
      eggheadLessonId: LESSON,
      ...fields,
    },
    resources: [],
  });
const course = () =>
  post({ postType: "course", eggheadLessonId: undefined, eggheadPlaylistId: PLAYLIST });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_INDEX", undefined);
  vi.stubEnv("BUILDER_INDEX_PAUSED", undefined);
  mocks.fetch.mockRejectedValue(new Error("network blocked"));
  vi.stubGlobal("fetch", mocks.fetch);
  tables = { lessons: [], playlists: [] };
  index.clear();
  teachers.clear();
  credits = [];
  mocks.credits.mockImplementation(async ({ where }: { where: Predicate }) => credits.filter(where));
  mocks.profile.mockImplementation(async (userId: string) => {
    const name = { owner: "Post Owner", teacher: "Real Teacher" }[userId];
    if (!name) throw new Error("no-account");
    return { id: 9, full_name: name, instructor: { full_name: name } };
  });
  mocks.search.mockImplementation(async ({ q, filter_by }: { q: string; filter_by: string }) => {
    expect(q).toBe("*");
    return { hits: named(filter_by).map((id) => ({ document: { id, ...teachers.get(id) } })) };
  });
  mocks.upsert.mockImplementation(
    async ({ id, type, instructor_name, instructor }: { id: string; type: string } & Teacher) => {
      index.set(id, type);
      teachers.set(id, { instructor_name, instructor });
    },
  );
  mocks.remove.mockImplementation(async (filter: string) => removeFrom(filter));
  mocks.query.mockImplementation(async (sql: string, [id]: [number]) => {
    const table = /FROM (\w+) WHERE id = \$1$/.exec(sql)?.[1] ?? "";
    const rows = tables[table]?.filter((row) => row.id === id) ?? [];
    return { rows: rows.map((row) => ({ id: row.id, published_at: row.published_at })) };
  });
});
afterEach(() => {
  expect(mocks.fetch).not.toHaveBeenCalled();
  // A failed removal is only logged, so a filter that can't be read has to show here.
  for (const [filter] of mocks.remove.mock.calls) expect(() => removeFrom(filter)).not.toThrow();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("indexing a published post", () => {
  // The two records can disagree for a while, so the lesson's state can't matter here.
  it.each(["published", "approved", "cancelled"])("works while its lesson is %s", async (state) => {
    tables["lessons"] = [{ id: LESSON, published_at, state }];
    await upsertPostToTypeSense(post(), "save");
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "10", published_at_timestamp: published_at.getTime() }),
    );
    expect(mocks.query.mock.lastCall?.[0]).toContain(AS_UTC);
  });

  it("leaves the date out when the lesson has none", async () => {
    tables["lessons"] = [{ id: LESSON, published_at: null, state: "approved" }];
    await upsertPostToTypeSense(post(), "save");
    expect(mocks.upsert.mock.lastCall?.[0]).toMatchObject({ id: "10" });
    expect(mocks.upsert.mock.lastCall?.[0]).not.toHaveProperty("published_at_timestamp");
  });

  it("reads a course from its playlist", async () => {
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "approved" }];
    await upsertPostToTypeSense(course(), "save");
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "20",
        type: "playlist",
        published_at_timestamp: published_at.getTime(),
      }),
    );
    expect(mocks.query.mock.lastCall?.[0]).toContain(AS_UTC);
  });

  it.each([
    ["Lesson 10 not found", post],
    ["Playlist 20 not found", course],
  ])("still throws: %s", async (message, make) => {
    await expect(upsertPostToTypeSense(make(), "save")).rejects.toThrow(message);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe("the teacher in search", () => {
  const KNOWN = { instructor_name: "Known Teacher", instructor: { id: 5, slug: "known", url: "x" } };
  const credit = (userId: string, extra: Record<string, unknown> = {}) => ({
    id: `credit-${userId}`,
    userId,
    contentId: "post_1",
    active: true,
    deletedAt: null,
    contributionType: { slug: "author" },
    user: { name: `${userId} in our records` },
    ...extra,
  });
  const inSearch = (id: string, type: string, teacher: Teacher = KNOWN) => {
    index.set(id, type);
    teachers.set(id, teacher);
  };
  const save = async (saved = post()) => {
    await upsertPostToTypeSense(saved, "save");
    const { id, instructor_name, instructor } = mocks.upsert.mock.lastCall?.[0] ?? {};
    return { id, instructor_name, instructor };
  };
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
    log = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
  });

  it.each(["author", "instructor"])("is whoever is recorded as its %s", async (slug) => {
    inSearch("10", "lesson");
    credits = [credit("teacher", { contributionType: { slug } })];
    // The whole object: nothing of the one before stays in it.
    expect(await save()).toEqual({
      id: "10",
      instructor_name: "Real Teacher",
      instructor: { id: 9, name: "Real Teacher" },
    });
    expect(mocks.profile.mock.calls).toEqual([["teacher"]]);
  });

  it("among several is the owner, else whoever search names, else the first by id", async () => {
    const two = [credit("nobody", { id: "b" }), credit("teacher", { id: "a" })];
    credits = [...two, credit("owner", { id: "z" })];
    inSearch("10", "lesson", { instructor_name: "teacher in our records" });
    expect(await save()).toMatchObject({ instructor_name: "Post Owner" });
    credits = two;
    inSearch("10", "lesson");
    expect(await save()).toMatchObject({ instructor_name: "Real Teacher" });
    // Rails doesn't know them, so their entry stays as it is.
    const second = { ...KNOWN, instructor_name: "Nobody in  our RECORDS" };
    inSearch("10", "lesson", second);
    expect(await save()).toEqual({ id: "10", ...second });
    expect(mocks.profile.mock.lastCall).toEqual(["nobody"]);
  });

  it.each([
    ["switched off", { active: false }],
    ["deleted", { deletedAt: published_at }],
    ["an editor's", { contributionType: { slug: "editor" } }],
    ["for another post", { contentId: "post_2" }],
  ])("isn't taken from a record that is %s", async (_, extra) => {
    credits = [credit("teacher", extra)];
    expect(await save()).toMatchObject({ instructor_name: "Post Owner" });
    inSearch("10", "lesson");
    expect(await save()).toEqual({ id: "10", ...KNOWN });
  });

  it.each([
    ["10", "lesson", post],
    ["lesson_10", "lesson", post],
    ["talk_10", "talk", post],
    ["20", "playlist", course],
    ["playlist_20", "playlist", course],
  ])("stays as it is in %s when nobody is recorded", async (id, type, make) => {
    inSearch(id, type);
    const saved = await save(make());
    expect(saved).toEqual({ id: id.replace(/^\w+_/, ""), ...KNOWN });
    // The next save finds it under the new name.
    expect(await save(make())).toEqual(saved);
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it("isn't taken from another kind with the same number", async () => {
    inSearch("10", "playlist");
    inSearch("podcast_10", "podcast");
    expect(await save()).toMatchObject({ instructor_name: "Post Owner" });
  });

  it("comes from the post's own entry, and from an older one when that has none", async () => {
    inSearch("lesson_10", "lesson");
    inSearch("10", "lesson", { instructor_name: "Newer" });
    expect(await save()).toMatchObject({ instructor_name: "Newer" });
    inSearch("lesson_10", "lesson");
    inSearch("10", "lesson", {});
    expect(await save()).toEqual({ id: "10", ...KNOWN });
  });

  it("stays empty when the entry names nobody", async () => {
    inSearch("10", "lesson", {});
    expect(await save()).toEqual({ id: "10", instructor_name: undefined, instructor: undefined });
  });

  it("is the owner for a post that is new in search", async () => {
    expect(await save()).toMatchObject({
      instructor_name: "Post Owner",
      instructor: { id: 9, name: "Post Owner" },
    });
    mocks.profile.mockRejectedValueOnce(new Error("egghead profile fetch failed: 503"));
    index.clear();
    mocks.upsert.mockClear();
    await expect(save()).rejects.toThrow("503");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  describe.each([
    ["can't be read", () => mocks.profile.mockRejectedValue(new Error("token-expired"))],
    ["has no teacher's name", () => mocks.profile.mockResolvedValue({ id: 9, full_name: "Else" })],
  ])("when the recorded person's profile %s", (_, broken) => {
    const NAME = "Matías Hernández";
    const named = { instructor_name: NAME, instructor: { name: NAME } };
    beforeEach(() => {
      broken();
      // As the import stored some of them.
      credits = [credit("teacher", { user: { name: "MatÃ\u00adas HernÃ¡ndez" } })];
    });

    it("stays as it is if that's who search names", async () => {
      const same = { ...KNOWN, instructor_name: "matias hernandez" };
      inSearch("10", "lesson", same);
      expect(await save()).toEqual({ id: "10", ...same });
      expect(mocks.profile.mock.calls).toEqual([["teacher"]]);
    });

    it.each([
      ["somebody else", KNOWN],
      ["nobody", {}],
      ["nothing yet", null],
    ])("is their name in our records if search has %s", async (_what, entry) => {
      if (entry) inSearch("10", "lesson", entry);
      expect(await save()).toEqual({ id: "10", ...named });
    });

    it("stays, and the log says so, if we don't know their name either", async () => {
      credits = [credit("teacher", { user: { name: null } })];
      inSearch("10", "lesson");
      expect(await save()).toEqual({ id: "10", ...KNOWN });
      expect(log).toHaveBeenLastCalledWith(
        'Post post_1: the recorded teacher teacher has no name, search keeps "Known Teacher"',
      );
      inSearch("10", "lesson", {});
      await save();
      expect(log).toHaveBeenLastCalledWith(
        "Post post_1: the recorded teacher teacher has no name, search keeps naming nobody",
      );
      index.clear();
      mocks.upsert.mockClear();
      await expect(save()).rejects.toThrow("without a name");
      expect(mocks.upsert).not.toHaveBeenCalled();
    });
  });

  it("writes nothing when search or the records can't be read", async () => {
    inSearch("10", "lesson");
    mocks.search.mockRejectedValueOnce(new Error("index offline"));
    await expect(save()).rejects.toThrow("index offline");
    mocks.credits.mockRejectedValueOnce(new Error("database offline"));
    await expect(save()).rejects.toThrow("database offline");
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(teachers.get("10")).toEqual(KNOWN);
  });
});

it.each([
  ["lesson", "free", true],
  ["lesson", "pro", false],
  ["course", "free", false],
  ["course", "pro", false],
  ["article", "free", false],
] as const)("a %s that is %s says so in search", async (postType, access, free) => {
  tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
  tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
  const saved = post({ postType, access, eggheadPlaylistId: PLAYLIST });
  await upsertPostToTypeSense(saved, "save");
  await upsertPostToTypeSense(saved, "publish");
  expect(mocks.upsert).toHaveBeenCalledTimes(2);
  for (const [document] of mocks.upsert.mock.calls) {
    expect(document.access_state).toBe(postType === "article" ? undefined : access);
    // egghead.io only marks lessons.
    expect(searchResultFromLegacyDocument(document)?.free).toBe(free);
  }
});

it.each([
  ["draft", "save", "approved"],
  ["archived", "archive", "cancelled"],
] as const)("takes a %s post out of the index", async (state, action, lesson) => {
  tables["lessons"] = [{ id: LESSON, published_at: null, state: lesson }];
  await upsertPostToTypeSense(post({ state }), action);
  expect(mocks.remove.mock.calls).toEqual([
    [
      `(id:=[\`10\`, \`lesson_10\`, \`talk_10\`, \`tip_10\`] && type:=[lesson, talk, tip]) || (id:=[\`10\`] && type:=[podcast]) || ${OWN}`,
    ],
  ]);
  expect(mocks.upsert).not.toHaveBeenCalled();
});

describe("taking a post out of search", () => {
  const NONE = { eggheadLessonId: undefined, eggheadPlaylistId: undefined };
  const BOTH = { eggheadLessonId: LESSON, eggheadPlaylistId: PLAYLIST };
  /** Not ours: another kind with one of our numbers, or a number that only looks like it. */
  const others = [
    ["podcast_10", "podcast"],
    ["podcast_20", "podcast"],
    ["course_10", "course"],
    ["course_20", "course"],
    ["playlist_10", "playlist"],
    ["lesson_20", "lesson"],
    ["lesson_1", "lesson"],
    ["100", "lesson"],
  ] as const;
  const entries = () => Object.fromEntries(index);
  /** Everything a post with both numbers can have, whatever it is now. */
  const everything = [
    ["lesson_10", "lesson"],
    ["talk_10", "talk"],
    ["playlist_20", "playlist"],
  ] as const;
  const put = (list: readonly (readonly [string, string])[]) => {
    for (const [id, kind] of list) index.set(id, kind);
  };
  beforeEach(() => {
    tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
    put(others);
  });

  const KINDS = [
    ["lesson", { eggheadLessonId: LESSON }, "10", "lesson"],
    ["course", { eggheadPlaylistId: PLAYLIST }, "20", "playlist"],
    ["article", {}, "1", "article"],
  ] as const;

  it.each(KINDS)("finds a %s where it was put, and nobody else's", async (postType, numbers, id, type) => {
    const mine = post({ ...NONE, postType, ...numbers });
    await upsertPostToTypeSense(mine, "publish");
    expect(entries()).toEqual({ ...Object.fromEntries(others), [id]: type });
    await removePostFromTypeSense(mine);
    expect(entries()).toEqual(Object.fromEntries(others));
  });

  // These have the very id, but are of another kind.
  it.each([
    ["lesson", { "10": "playlist", "20": "lesson", "1": "lesson" }],
    ["course", { "10": "playlist", "20": "course", "1": "playlist" }],
    ["article", { "10": "playlist", "20": "talk", "1": "talk" }],
    ["podcast", { "10": "article", "20": "podcast", "1": "lesson" }],
  ])("a %s that goes leaves another kind with its number", async (postType, theirs) => {
    put(Object.entries(theirs));
    await removePostFromTypeSense(post({ postType, ...BOTH }));
    expect(entries()).toMatchObject(theirs);
  });

  it.each(["lesson", "course", "article", "podcast"])(
    "a %s that goes takes all it had, also from when it was another kind",
    async (postType) => {
      for (const own of ["article", "podcast"]) {
        put([...everything, ["10", "lesson"], ["20", "playlist"], ["1", own]]);
        await removePostFromTypeSense(post({ postType, ...BOTH }));
        expect(entries()).toEqual(Object.fromEntries(others));
      }
      // The old site's own podcasts are never under the bare number.
      put([["10", "podcast"]]);
      await removePostFromTypeSense(post({ postType, ...BOTH }));
      expect(entries()).toEqual(Object.fromEntries(others));
      put([...everything, ["10", "talk"], ["20", "playlist"], ["1", "article"]]);
      await upsertPostToTypeSense(post({ postType, state: "draft", ...BOTH }), "save");
      expect(entries()).toEqual(Object.fromEntries(others));
    },
  );

  it.each(KINDS)("a saved %s is in search once, whatever it was before", async (postType, _, id, type) => {
    put([...everything, ["10", "lesson"], ["20", "playlist"], ["1", "article"]]);
    const removals: number[] = [];
    mocks.remove.mockImplementation(async (filter: string) => {
      removals.push(mocks.upsert.mock.calls.length);
      removeFrom(filter);
    });
    await upsertPostToTypeSense(post({ postType, ...BOTH }), "save");
    expect(entries()).toEqual({ ...Object.fromEntries(others), [id]: type });
    // Only once its own is in, so that it's never missing.
    expect(removals).toEqual([1]);
  });

  it.each(KINDS)("a %s that didn't get in keeps the old entries", async (postType) => {
    put(everything);
    const before = entries();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await upsertPostToTypeSense(post({ postType, ...BOTH }), "save");
    expect(entries()).toEqual(before);
    log.mockRestore();
  });

  it("a podcast doesn't get in, so its save takes nothing out", async () => {
    put([["10", "lesson"]]);
    const podcast = post({ postType: "podcast" });
    await expect(upsertPostToTypeSense(podcast, "save")).rejects.toThrow("Unsupported post type");
    expect(entries()).toMatchObject({ "10": "lesson" });
  });

  it.each([
    ["lesson", { eggheadLessonId: null, eggheadPlaylistId: null }],
    ["lesson", NONE],
    ["course", NONE],
    ["podcast", NONE],
  ])("asks only for its own id when a %s has no number: %j", async (postType, numbers) => {
    await removePostFromTypeSense(post({ postType, ...numbers }));
    expect(mocks.remove.mock.calls).toEqual([[OWN]]);
  });

  it("lives with an index that is down", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.remove.mockRejectedValueOnce(new Error("index offline"));
    await removePostFromTypeSense(post());
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
