import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";
import { PostSchema, type Post } from "../../src/lib/posts";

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
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.device }));
vi.mock("@/server/require-editor", () => ({ requireCanManageResource: vi.fn() }));
vi.mock("@/server/video-parent-access", () => ({
  canAttachVideo: vi.fn(),
  requireAttachableVideo: vi.fn(),
}));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/posts/read", () => ({ getPost: async (id: string) => mocks.posts.get(id) }));
vi.mock("@/lib/posts-version-query", () => ({ createNewPostVersion: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({
  refreshPostInTypeSense: vi.fn(),
  upsertPostToTypeSense: mocks.index,
}));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn() }));
vi.mock("@/lib/egghead/auth", () => ({
  getEggheadUserProfile: async (id: string) => ({ id: railsId(id), instructor: { id: 5 } }),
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
  courseBuilderAdapter: {
    getVideoResource: vi.fn(),
    updateContentResourceFields: async ({ id, fields }: Pick<Post, "id" | "fields">) => {
      mocks.posts.set(id, { ...PostSchema.parse(mocks.posts.get(id)), fields });
    },
  },
}));

const { createPost, updatePost } = await import("@/lib/posts/write");
const { POST, PUT } = await import("@/app/api/posts/route");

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
