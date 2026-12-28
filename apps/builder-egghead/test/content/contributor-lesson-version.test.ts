import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";
import { EggheadApiError } from "../../src/errors/egghead-api-error";
import { generateContentHash, PostSchema, type Post } from "../../src/lib/posts";

/**
 * A contributor creates a lesson and edits it, from the browser and through the
 * API. The real writers and their legacy SQL run here, the SQL in SQLite.
 */
const sqlite = process.getBuiltinModule("node:sqlite");
let legacy = new sqlite.DatabaseSync(":memory:");

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  device: vi.fn(),
  posts: new Map<string, unknown>(),
  query: vi.fn(),
  index: vi.fn(),
  profile: vi.fn(),
  send: vi.fn(),
  version: vi.fn(),
  stored: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.device }));
vi.mock("@/server/require-editor", () => ({
  requireCanManageResource: vi.fn(),
  requireContentEditor: vi.fn(),
}));
vi.mock("@/server/video-parent-access", () => ({
  canAttachVideo: vi.fn(),
  requireAttachableVideo: vi.fn(),
}));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/lib/posts/read", () => ({ getPost: async (id: string) => mocks.posts.get(id) }));
vi.mock("@/lib/posts-version-query", () => ({ createNewPostVersion: mocks.version }));
vi.mock("@/lib/typesense/post", () => ({
  refreshPostInTypeSense: vi.fn(),
  upsertPostToTypeSense: mocks.index,
}));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn() }));
vi.mock("@/lib/egghead/auth", () => ({
  getEggheadUserProfile: mocks.profile,
}));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));
vi.mock("@/db", () => ({
  db: {
    insert: () => ({
      values: async (row: { id: string; type?: string }) => {
        if (row.type === "post") mocks.posts.set(row.id, storedPost(row));
      },
    }),
    query: { contributionTypes: { findFirst: async () => null } },
  },
  courseBuilderAdapter: { getVideoResource: vi.fn() },
}));
vi.mock("@/lib/posts/save-fields", () => ({
  savePostFields: async (id: string, fields: Partial<Post["fields"]>) => {
    const post = PostSchema.parse(mocks.posts.get(id));
    mocks.posts.set(id, { ...post, fields: { ...post.fields, ...fields } });
    mocks.stored(id, fields);
  },
}));

const { createPost, updatePost } = await import("@/lib/posts/write");
const { POST, PUT } = await import("@/app/api/posts/route");
const { savePost } = await import("@/app/(content)/posts/[slug]/edit/actions");

const railsId = (userId: string) => ({ writer: 77, boss: 99 })[userId] ?? 88;
const storedPost = (row: object) =>
  PostSchema.parse({
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    deletedAt: null,
    currentVersionId: null,
    organizationId: null,
    createdByOrganizationMembershipId: null,
    resources: [],
    tags: [],
    ...row,
  });
type RoleName = "contributor" | "admin";
const person = (id: string, name: RoleName) => {
  const user = { id, roles: [{ id: "r", name, description: null, active: true }] };
  return { user, ability: getAbility({ user }) };
};
const signedOut = { session: null, ability: getAbility({}) };

const request = (method: string, body: unknown) =>
  new NextRequest("https://builder.test/api/posts", { method, body: JSON.stringify(body) });
const answer = async (response: Response) => {
  if (!response.ok) throw new Error(`refused: ${response.status}`);
  return PostSchema.pick({ id: true }).parse(await response.json());
};

const changes = (title: string) => ({
  title,
  postType: "lesson" as const,
  state: "draft" as const,
  visibility: "public" as const,
  access: "pro" as const,
});

const ways = {
  browser: {
    signIn: (id: string, role: RoleName = "contributor") => {
      const { user, ability } = person(id, role);
      mocks.session.mockResolvedValue({ session: { user }, ability });
    },
    create: () => createPost({ title: "First title", postType: "lesson" }),
    edit: (id: string, title: string) => updatePost({ id, fields: changes(title) }),
  },
  // An API token comes with no session at all.
  api: {
    signIn: (id: string, role: RoleName = "contributor") => {
      mocks.session.mockResolvedValue(signedOut);
      mocks.device.mockResolvedValue(person(id, role));
    },
    create: async () =>
      answer(await POST(request("POST", { title: "First title", postType: "lesson" }))),
    edit: async (id: string, title: string) =>
      answer(await PUT(request("PUT", { id, fields: changes(title) }))),
  },
};

/** A lesson the writer made earlier, with its first version. */
const existingLesson = () => {
  legacy.exec(`
    INSERT INTO lessons (id, title, state, current_lesson_version_id) VALUES (1, 'First title', 'approved', 1);
    INSERT INTO lesson_versions (id, lesson_id, notes, user_id) VALUES (1, 1, 'Initial version', 77)`);
  const fields = { ...changes("First title"), slug: "first-title~abc", eggheadLessonId: 1 };
  mocks.posts.set("post_abc", storedPost({ id: "post_abc", type: "post", createdById: "writer", fields }));
  return "post_abc";
};

const lessons = () =>
  legacy.prepare("SELECT id, title, current_lesson_version_id AS version FROM lessons").all();
const versions = () =>
  legacy.prepare("SELECT id, lesson_id, notes, user_id FROM lesson_versions").all();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_PUBLISHING_PAUSED", undefined);
  vi.stubEnv("BUILDER_POST_CREATION_PAUSED", undefined);
  mocks.posts.clear();
  mocks.send.mockReset();
  mocks.index.mockReset();
  mocks.version.mockReset();
  mocks.stored.mockReset();
  mocks.profile.mockReset();
  mocks.profile.mockImplementation(async (id: string) => ({ id: railsId(id), instructor: { id: 5 } }));
  legacy = new sqlite.DatabaseSync(":memory:");
  legacy.function("NOW", () => "2026-02-01");
  legacy.exec(`
    CREATE TABLE lessons (
      id INTEGER PRIMARY KEY, title TEXT, instructor_id INTEGER, slug TEXT, resource_type TEXT,
      state TEXT, created_at TEXT, updated_at TEXT, published_at TEXT, visibility_state TEXT,
      guid TEXT, is_pro_content INTEGER, free_forever INTEGER, published INTEGER, duration INTEGER,
      summary TEXT, current_video_hls_url TEXT, current_lesson_version_id INTEGER);
    CREATE TABLE lesson_versions (
      id INTEGER PRIMARY KEY, lesson_id INTEGER, notes TEXT, user_id INTEGER, created_at TEXT)`);
  mocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
    const values = params.map((value, i): [string, string | number | null] => [
      `$${i + 1}`,
      typeof value === "string" || typeof value === "number"
        ? value
        : typeof value === "boolean"
          ? Number(value)
          : value instanceof Date
            ? value.toISOString()
            : null,
    ]);
    return { rows: legacy.prepare(sql).all(Object.fromEntries(values)) };
  });
});

describe.each(Object.entries(ways))("a contributor, from the %s", (_, way) => {
  it("creates a lesson, with one version in their name", async () => {
    way.signIn("writer");
    await way.create();
    expect(mocks.posts.size).toBe(1);
    expect(lessons()).toMatchObject([{ id: 1, title: "First title", version: 1 }]);
    expect(versions()).toMatchObject([
      { id: 1, lesson_id: 1, notes: "Initial version", user_id: 77 },
    ]);
  });

  it("edits their own lesson, with one more version and a search update", async () => {
    const id = existingLesson();
    way.signIn("writer");
    await way.edit(id, "Second title");
    expect(lessons()).toMatchObject([{ id: 1, title: "Second title", version: 2 }]);
    expect(versions()).toMatchObject([
      { notes: "Initial version" },
      { id: 2, lesson_id: 1, notes: "Post metadata updated", user_id: 77 },
    ]);
    expect(mocks.index).toHaveBeenCalledTimes(1);
  });

  it("is still refused someone else's lesson", async () => {
    const id = existingLesson();
    way.signIn("someone-else");
    await expect(way.edit(id, "Second title")).rejects.toThrow(/Unauthorized|refused: 401/);
    expect(lessons()).toMatchObject([{ title: "First title", version: 1 }]);
    expect(versions()).toHaveLength(1);
    expect(mocks.index).not.toHaveBeenCalled();
  });

  it("gets a version in the admin's name when an admin edits their lesson", async () => {
    const id = existingLesson();
    way.signIn("boss", "admin");
    await way.edit(id, "Second title");
    expect(versions()).toMatchObject([{ user_id: 77 }, { id: 2, lesson_id: 1, user_id: 99 }]);
  });
});

describe("when the person saving can't be looked up on the old site", () => {
  const untouched = (id: string) => {
    expect(lessons()).toMatchObject([{ title: "First title", version: 1 }]);
    expect(versions()).toHaveLength(1);
    expect(mocks.posts.get(id)).toMatchObject({ fields: { title: "First title" } });
    expect(mocks.index).not.toHaveBeenCalled();
  };

  it.each([
    [new Error("token-expired"), 401, /sign in again/i, "egghead_sign_in_expired"],
    [new Error("no-token"), 401, /sign in again/i, "egghead_sign_in_expired"],
    [new EggheadApiError("refused", 401), 401, /sign in again/i, "egghead_sign_in_expired"],
    [new EggheadApiError("down", 502), 503, /did not answer/, undefined],
    [new TypeError("fetch failed"), 503, /did not answer/, undefined],
  ])("%s stops an edit before anything is saved, and says why", async (error, status, message, code) => {
    const id = existingLesson();
    mocks.profile.mockRejectedValue(error);

    ways.browser.signIn("writer");
    expect(await savePost({ id, fields: changes("Second title") })).toEqual({
      refused: expect.stringMatching(message),
    });
    untouched(id);

    ways.api.signIn("writer");
    const response = await PUT(request("PUT", { id, fields: changes("Second title") }));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: expect.stringMatching(message), code });
    untouched(id);
  });

  it("stops a create too, with nothing saved", async () => {
    mocks.profile.mockRejectedValue(new Error("token-expired"));
    ways.api.signIn("writer");
    const response = await POST(request("POST", { title: "First title", postType: "lesson" }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: expect.stringMatching(/sign in again/i),
      code: "egghead_sign_in_expired",
    });
    expect(lessons()).toEqual([]);
    expect(mocks.posts.size).toBe(0);
  });

  it("stops a create by someone with no instructor profile", async () => {
    mocks.profile.mockResolvedValue({ id: 77 });
    ways.api.signIn("writer");
    const response = await POST(request("POST", { title: "First title", postType: "lesson" }));
    expect(response.status).toBe(401);
    expect(await response.json()).toHaveProperty("code", "egghead_instructor_missing");
    expect(mocks.posts.size).toBe(0);
  });

  it("still saves an edit that needs no new version", async () => {
    const id = existingLesson();
    const post = PostSchema.parse(mocks.posts.get(id));
    mocks.posts.set(id, { ...post, currentVersionId: `version~${generateContentHash(post)}` });
    mocks.profile.mockRejectedValue(new Error("token-expired"));
    ways.browser.signIn("writer");
    const fields = { ...changes("First title"), visibility: "unlisted" as const };
    expect(await savePost({ id, fields })).toHaveProperty("post.fields.visibility", "unlisted");
    expect(mocks.profile).not.toHaveBeenCalled();
    expect(versions()).toHaveLength(1);
    expect(mocks.index).toHaveBeenCalledTimes(1);
  });
});

describe("a step that fails after the save", () => {
  it("doesn't stop an edit from reaching search", async () => {
    const id = existingLesson();
    legacy.exec("DROP TABLE lesson_versions");
    ways.browser.signIn("writer");
    expect(await savePost({ id, fields: changes("Second title") })).toHaveProperty(
      "post.fields.title",
      "Second title",
    );
    expect(mocks.index).toHaveBeenCalledTimes(1);
  });

  it("doesn't stop it either when the builder's own version is the one that fails", async () => {
    const id = existingLesson();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.version.mockRejectedValue(new Error("no version"));
    ways.browser.signIn("writer");
    expect(await savePost({ id, fields: changes("Second title") })).toHaveProperty(
      "post.fields.title",
      "Second title",
    );
    expect(log).toHaveBeenCalledWith(`Post ${id} saved without a new version`, expect.any(Error));
    expect(mocks.index).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("logs a version that came due without anyone looked up", async () => {
    const id = existingLesson();
    const post = PostSchema.parse(mocks.posts.get(id));
    mocks.posts.set(id, { ...post, currentVersionId: `version~${generateContentHash(post)}` });
    // Someone else's save lands right after ours, before we read the post back.
    mocks.stored.mockImplementation(() => {
      const mine = PostSchema.parse(mocks.posts.get(id));
      mocks.posts.set(id, { ...mine, fields: { ...mine.fields, title: "Theirs" } });
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    ways.browser.signIn("writer");
    const fields = { ...changes("First title"), visibility: "unlisted" as const };
    expect(await savePost({ id, fields })).toHaveProperty("post.fields.title", "Theirs");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("nobody was looked up"));
    expect(versions()).toHaveLength(1);
    log.mockRestore();
  });

  it("doesn't turn a created post into an error", async () => {
    mocks.send.mockRejectedValue(new Error("event API down"));
    ways.browser.signIn("writer");
    expect(await ways.browser.create()).toMatchObject({ fields: { title: "First title" } });
    // One event for the lesson and one for the post, and neither got through.
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.posts.size).toBe(1);
    expect(versions()).toHaveLength(1);
  });
});

it("savePost only takes the access the author chose, not the one a page happens to send", async () => {
  ways.browser.signIn("writer");
  const id = existingLesson();
  const fields = { ...changes("First title"), access: "free" as const };
  // A page from before this rule sends no choice either.
  await savePost({ id, fields }, "save");
  expect(mocks.stored.mock.lastCall?.[1]).not.toHaveProperty("access");
  expect(await savePost({ id, fields }, "save")).toHaveProperty("post.fields.access", "pro");
  expect(await savePost({ id, fields }, "save", "free")).toHaveProperty("post.fields.access", "free");
  expect(mocks.stored.mock.lastCall?.[1]).toMatchObject({ access: "free", isProContent: false });
  // Picked again although it applies already: it may only apply because of a course.
  await savePost({ id, fields }, "save", "free");
  expect(mocks.stored.mock.lastCall?.[1]).toMatchObject({ access: "free", isProContent: false });
  await expect(
    Promise.resolve(Reflect.apply(savePost, undefined, [{ id, fields }, "save", "cheap"])),
  ).rejects.toThrow("Invalid post update");
});

it("a PUT with another access than the one that applies is a choice, with the same one it isn't", async () => {
  ways.api.signIn("writer");
  const id = existingLesson();
  const put = async (access: "free" | "pro" | undefined) => {
    await answer(await PUT(request("PUT", { id, fields: { ...changes("First title"), access } })));
    return mocks.stored.mock.lastCall?.[1];
  };
  expect(await put(undefined)).not.toHaveProperty("access");
  expect(await put("pro")).not.toHaveProperty("access");
  expect(await put("free")).toMatchObject({ access: "free", isProContent: false });
});

it("savePost doesn't dress up other errors as a refusal", async () => {
  const id = existingLesson();
  ways.browser.signIn("someone-else");
  await expect(savePost({ id, fields: changes("Second title") })).rejects.toThrow("Unauthorized");
});
