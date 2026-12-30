import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from "@egghead/core/typesense-schema";

import { getAbility } from "../../src/ability";
import { DELETE, GET, PUT } from "../../src/app/api/posts/route";
import { POST as replaceTags } from "../../src/app/api/tags/[postId]/route";
import {
  contentContributions,
  contentResource,
  contentResourceResource,
  contentResourceTag,
  contentResourceVersion,
  tag,
} from "../../src/db/schema";
import { generateContentHash, PostSchema, PostUpdateSchema } from "../../src/lib/posts";
import { getAllPosts, getAllPostsForUser, getPost, getPostTags } from "../../src/lib/posts/read";
import {
  addTagToPost,
  deletePost as deleteOnScreen,
  removeTagFromPost,
  setPrimaryTagToPost,
  updatePost as saveOnScreen,
  updatePostInstructor,
} from "../../src/lib/posts/write";
import {
  addEggheadLessonToPlaylist,
  addResourceToResource,
  removeEggheadLessonFromPlaylist,
  removePostFromCoursePost,
  removeSection,
  updateResourcePosition,
  updateResourcePositions,
} from "../../src/lib/posts/playlists";
import { fakeOldIndex } from "./fake-old-index";
import { TELLS_EGGHEAD } from "./post-writers";
import { courseAccessFromFields } from "../../../web/src/content/course-access";
import {
  lessonExplicitlyProFromFields,
  lessonFreeForeverFromFields,
  lessonRequiresAccess,
} from "../../../web/src/content/lesson-access";

const mocks = vi.hoisted(() => ({
  blocked: vi.fn(() => {
    throw new Error("Rails disabled");
  }),
  session: vi.fn(),
  device: vi.fn(),
  invalidate: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  transaction: vi.fn(),
  refreshWeb: vi.fn(),
  pagesBeforeDelete: vi.fn(),
}));
vi.mock("@/lib/posts/refresh-web", () => ({
  pagesBeforeDelete: mocks.pagesBeforeDelete,
  refreshWeb: mocks.refreshWeb,
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  unstable_cache: (read: unknown) => read,
  revalidateTag: mocks.invalidate,
  revalidatePath: mocks.invalidate,
}));
vi.mock("@/lib/pricing-query", () => ({}));
vi.mock("@/lib/utils/logger", () => ({ logger: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.device }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.blocked } }));
const legacy = vi.hoisted(() => ({
  eggheadPgQuery: vi.fn(),
  getEggheadToken: vi.fn(),
  updateEggheadPlaylist: vi.fn(),
  endEggheadLesson: vi.fn(),
  setLessonPublishedAt: vi.fn(),
  syncEggheadResourceInstructor: vi.fn(),
  writeLegacyTaggingsToEgghead: vi.fn(),
  determineEggheadAccess: vi.fn(),
  determineEggheadLessonState: vi.fn(),
  determineEggheadVisibilityState: vi.fn(),
  updateEggheadLesson: vi.fn(),
  createEggheadLessonVersion: vi.fn(),
  getEggheadUserProfile: vi.fn<() => Promise<{ id: number; instructor?: { full_name: string } }>>(
    mocks.blocked,
  ),
  getEggheadResource: vi.fn(),
}));
vi.hoisted(() => {
  if (!process.env.SWITCHB_REHEARSAL)
    vi.doMock("@/db/eggheadPostgres", () => ({
      eggheadPgQuery: legacy.eggheadPgQuery,
      getEggheadPostgresClient: mocks.blocked,
    }));
});
vi.mock("@/lib/egghead", () => ({
  ...legacy,
  endEggheadPlaylist: mocks.blocked,
  setPlaylistPublishedAt: mocks.blocked,
  clearLessonPublishedAt: mocks.blocked,
  clearPlaylistPublishedAt: mocks.blocked,
  buildTracklistReorderQuery: () => ({ sql: "", params: [] }),
}));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: mocks.blocked }));
vi.mock("@/lib/typesense/client", () => ({
  getTypesenseCollectionName: () => "lessons",
  createTypesenseClient: () => ({
    collections: (name: string) => {
      expect(["lessons", "staged_test"]).toContain(name);
      // In the new mode, both are kept.
      if (name === "lessons" && process.env.BUILDER_CB_INDEX === "true") return old.collection;
      return {
        retrieve: async () => ({ ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA, name }),
        documents: (id?: string) => ({
          upsert: mocks.upsert,
          search: async () => ({ hits: [...documents.values()].map((document) => ({ document })) }),
          delete: () => mocks.remove(id),
        }),
      };
    },
  }),
}));

// Exercise the real readers, version pointer, permissions and staged document
// builder against synthetic CB rows. Only storage and transport are replaced.
type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;
type Query = { where: Predicate };
vi.mock("drizzle-orm", async (original) => ({
  ...(await original<typeof import("drizzle-orm")>()),
  eq: (column: { name: string }, value: unknown) => (row: Row) => row[column.name] === value,
  isNull: (column: { name: string }) => (row: Row) => row[column.name] == null,
  and:
    (...parts: Predicate[]) =>
    (row: Row) =>
      parts.every((part) => part(row)),
  or:
    (...parts: Predicate[]) =>
    (row: Row) =>
      parts.some((part) => part(row)),
  inArray: (column: { name: string }, ids: string[]) => (row: Row) =>
    ids.includes(String(row[column.name])),
}));
vi.mock("@/db", () => ({
  get db() {
    return database();
  },
  courseBuilderAdapter: {
    getContentResource: (id: string) => resource(id),
    getVideoResource: mocks.blocked,
  },
}));

const tables = [
  contentResource,
  contentResourceResource,
  contentResourceTag,
  contentResourceVersion,
  contentContributions,
  tag,
];
type Table = (typeof tables)[number];
const store = new Map<Table, Row[]>();
const rows = (table: Table) => store.get(table) ?? [];
const resource = (id: unknown) => rows(contentResource).find((row) => row.id === id);
const fields = (id: string) => resource(id)?.fields as Row;
const links = () => rows(contentResourceResource);
const versions = () => rows(contentResourceVersion);
const documents = new Map<string, Row>();
let old = fakeOldIndex();
const defaults = {
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  organizationId: null,
  createdByOrganizationMembershipId: null,
};
let failUpdate: Table | undefined;
let failWrites = false;
let failLinks = false;
let authorType: { id: string } | undefined;

function database() {
  const findMany =
    (key: Table) =>
    ({ where }: Query) =>
      rows(key).filter(where);
  const edges = ({ where }: Query) =>
    links()
      .filter(where)
      .map((link) => ({
        ...link,
        resource: resource(link.resourceId),
        resourceOf: {
          ...resource(link.resourceOfId),
          resourceOf: links()
            .filter((edge) => !edge.deletedAt && edge.resourceId === link.resourceOfId)
            .map((edge) => ({ ...edge, resourceOf: resource(edge.resourceOfId) })),
        },
      }));
  const pages = (query: Query) =>
    findMany(contentResource)(query).map((post) => ({
      ...post,
      contributions: rows(contentContributions)
        .filter((credit) => credit.contentId === post.id)
        .map((credit) => ({
          ...credit,
          contributionType: { slug: credit.contributionTypeId },
          user: { name: credit.userId },
        })),
      resources: edges({ where: (edge) => edge.resourceOfId === post.id }),
      tags: rows(contentResourceTag)
        .filter((edge) => edge.contentResourceId === post.id)
        .map((edge) => ({ ...edge, tag: rows(tag).find((row) => row.id === edge.tagId) })),
    }));
  return {
    query: {
      contentResource: {
        findMany: pages,
        findFirst: (query: Query) => pages(query)[0],
      },
      contentResourceResource: {
        findMany: (query: Query) => {
          if (failLinks) {
            failLinks = false;
            throw new Error("lookup failed");
          }
          return edges(query);
        },
        findFirst: (query: Query) => edges(query)[0],
      },
      contentResourceVersion: { findFirst: ({ where }: Query) => versions().findLast(where) },
      contentResourceTag: { findMany: findMany(contentResourceTag) },
      contentContributions: {
        findMany: (query: Query) =>
          findMany(contentContributions)(query).map((credit) => ({
            ...credit,
            contributionType: { slug: credit.contributionTypeId },
          })),
      },
      contributionTypes: { findFirst: () => authorType },
      users: {
        findFirst: () => ({
          id: "next",
          roles: [
            {
              active: true,
              deletedAt: null,
              role: { name: "contributor", active: true, deletedAt: null },
            },
          ],
        }),
      },
      tag: {
        findMany: findMany(tag),
        findFirst: (query: Query) => findMany(tag)(query)[0],
      },
    },
    select: () => ({
      from: (table: Table) => ({
        // Only the old index asks this way, for a lesson's courses and its video's length.
        innerJoin: () => ({ where: async () => [] }),
        where: (where: Predicate) => {
          const found = rows(table).filter(where);
          return Object.assign(found, { for: () => found });
        },
      }),
    }),
    insert: (table: Table) => ({
      values: (values: Row | Row[]) => {
        if (failWrites) throw new Error("write failed");
        for (const row of Array.isArray(values) ? values : [values])
          rows(table).push({ ...defaults, ...row });
      },
    }),
    update: (table: Table) => ({
      set: (values: Row) => ({
        where: (where: Predicate) => {
          if (failWrites || table === failUpdate) throw new Error("write failed");
          for (const row of rows(table).filter(where)) Object.assign(row, values);
        },
      }),
    }),
    delete: (table: Table) => ({
      where: (where: Predicate) => {
        if (failWrites) throw new Error("write failed");
        store.set(
          table,
          rows(table).filter((row) => !where(row)),
        );
      },
    }),
    transaction: mocks.transaction,
  };
}
function seed(id: string, postType: string, extra: Row = {}, type = "post") {
  rows(contentResource).push({
    ...defaults,
    id,
    type,
    createdById: "writer",
    fields: {
      title: id,
      slug: id + "~abc",
      postType,
      state: "published",
      visibility: "public",
      access: "pro",
      ...extra,
    },
  });
}
function link(parent: string, child: string, position = 0) {
  links().push({ ...defaults, resourceOfId: parent, resourceId: child, position });
}
function seedSectionAndTags() {
  seed("section", "lesson", {}, "section");
  link("course", "section");
  for (const id of ["topic", "other"])
    rows(tag).push({
      ...defaults,
      id,
      type: "topic",
      fields: { id: 1, name: id, label: null, description: null, slug: id },
    });
}
/** The mode that writes to Rails too. Rails takes everything. */
function useRails() {
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  for (const call of Object.values(legacy)) call.mockReset();
  legacy.getEggheadUserProfile.mockResolvedValue({ id: 77 });
  vi.stubGlobal("fetch", async () => Response.json({}));
}
function signIn(id = "writer", role = "contributor") {
  const user = { id, roles: [{ id: "role", name: role, active: true, description: null }] };
  const ability = getAbility({ user });
  mocks.session.mockResolvedValue({ session: { user }, ability });
  mocks.device.mockResolvedValue({ user, ability });
}
const put = (action: string, body: object) =>
  PUT(
    new NextRequest("https://builder.test/api/posts?action=" + action, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  );
const api = (action: string, data: Row = {}) =>
  put(action, { id: "lesson", fields: { title: "lesson", ...data } });
async function answerOf(answering: Promise<Response>) {
  // Next answers with a 500 too when a route throws.
  const response = await answering.catch(() => new Response(null, { status: 500 }));
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response.json();
}
/**
 * The two ways to save and delete. They share the writer below them, so every case
 * runs through both. The first one goes when the screens do.
 */
const WAYS = {
  "a screen": {
    updatePost: saveOnScreen,
    deletePost: deleteOnScreen,
    failed: (reason: string) => reason,
  },
  "/api/posts": {
    updatePost: async (...[post, action = "save"]: Parameters<typeof saveOnScreen>) =>
      PostSchema.parse(await answerOf(put(action, post))),
    deletePost: async (id: string) =>
      answerOf(
        DELETE(
          new NextRequest("https://builder.test/api/posts?id=" + id, { method: "DELETE" }),
        ),
      ),
    // A program isn't told the reason. Once its changes are saved, it hears that,
    // in the words of the screen.
    failed: () => "500 ",
  },
};
const edit = (id = "lesson", extra: Row = {}) =>
  PostUpdateSchema.parse({
    id,
    fields: { title: id, postType: fields(id).postType, ...extra },
  });
const add = () => addResourceToResource({ parentResourceId: "course", resource: { id: "lesson" } });
const remove = () => removePostFromCoursePost({ resourceOfId: "course", postId: "lesson" });
const move = {
  currentParentResourceId: "course",
  parentResourceId: "next",
  resourceId: "lesson",
  position: 2,
};
const bulk = (tags: Row[]) =>
  replaceTags(
    new NextRequest("https://builder.test/api/tags/lesson", {
      method: "POST",
      body: JSON.stringify(tags),
    }),
    { params: Promise.resolve({ postId: "lesson" }) },
  );
/** Every field of the lesson that says who can watch it. */
const accessFields = () =>
  Object.fromEntries(
    Object.entries(fields("lesson")).filter(([name]) => /access|free|pro_?content/i.test(name)),
  );
const requiresAccess = (courseLinked: boolean) =>
  lessonRequiresAccess({
    courseLinked,
    freeForever: lessonFreeForeverFromFields(fields("lesson")),
    isProContent: lessonExplicitlyProFromFields(fields("lesson")),
  });

beforeEach(() => {
  vi.clearAllMocks();
  for (const call of Object.values(legacy)) call.mockImplementation(mocks.blocked);
  vi.spyOn(console, "error").mockImplementation(() => {});
  if (!process.env.SWITCHB_REHEARSAL) vi.stubGlobal("fetch", mocks.blocked);
  vi.stubEnv("BUILDER_CB_POSTS", "true");
  vi.stubEnv("BUILDER_CB_INDEX", "true");
  vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test");
  // The first form of /api/posts. test/switchb/whole-way.test.ts has the other one.
  vi.stubEnv("BUILDER_HEADLESS_PUBLISHING", undefined);
  for (const key of ["BUILDER_INDEX_PAUSED", "BUILDER_PUBLISHING_PAUSED", "BUILDER_STRUCTURE_PAUSED"])
    vi.stubEnv(key, undefined);
  signIn();
  for (const table of tables) store.set(table, []);
  documents.clear();
  old = fakeOldIndex();
  failUpdate = undefined;
  failWrites = false;
  failLinks = false;
  authorType = { id: "author" };
  mocks.transaction.mockImplementation(
    async (run: (tx: ReturnType<typeof database>) => Promise<unknown>) => {
      const snapshot = tables.map((key) => [key, structuredClone(rows(key))] as const);
      try {
        return await run(database());
      } catch (error) {
        for (const [key, data] of snapshot) store.set(key, data);
        throw error;
      }
    },
  );
  mocks.upsert.mockImplementation((doc: Row) => documents.set(String(doc.id), doc));
  mocks.remove.mockImplementation((id: string) => documents.delete(id));
  seed("lesson", "lesson", { eggheadLessonId: 10, state: "draft" });
  seed("course", "course", { eggheadPlaylistId: 20 });
  seed("next", "course");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(mocks.blocked).not.toHaveBeenCalled();
});

it("leaves the old site's courses alone, also through its two helpers", async () => {
  link("course", "lesson");
  const item = { parentResourceId: "course", resourceId: "lesson" };
  expect(await addEggheadLessonToPlaylist(item)).toBeNull();
  expect(await removeEggheadLessonFromPlaylist(item)).toBeNull();
  expect(legacy.getEggheadToken).not.toHaveBeenCalled();
});

describe.each([
  "a screen",
  "/api/posts",
] as const)("CourseBuilder publication with Rails and PG blocked, through %s,", (way) => {
  const { updatePost, deletePost, failed } = WAYS[way];

  it("initializes once, versions changes, and reuses the pointer on unchanged and reverted saves", async () => {
    seed("video", "lesson", {}, "videoResource");
    link("lesson", "video");
    const first = await updatePost(edit());
    expect(versions()).toHaveLength(1);
    expect(first?.currentVersionId).toBe(versions()[0]?.id);
    const changed = await updatePost(edit("lesson", { body: "new body" }));
    expect(changed.currentVersionId).toBe("version~" + generateContentHash(changed));
    expect(versions()[1]).toMatchObject({
      parentVersionId: first.currentVersionId,
      createdById: "writer",
    });
    await updatePost(edit("lesson", { body: "new body" }));
    expect(versions()).toHaveLength(2);
    const reverted = await updatePost(edit("lesson", { body: "" }));
    expect(reverted.currentVersionId).toBe(first.currentVersionId);
    expect(resource("lesson")?.currentVersionId).toBe(first.currentVersionId);
    expect(versions()).toHaveLength(2);
    expect((await getPost("lesson"))?.resources?.[0]?.resourceId).toBe("video");
  });

  it("publishes by action, preserves the time on device save, hides, unpublishes and archives by CB ID", async () => {
    link("course", "lesson");
    await updatePost(edit(), "publish");
    const publishedAt = fields("lesson").publishedAt;
    expect(publishedAt).toEqual(expect.any(String));
    expect(documents.get("lesson")).toMatchObject({
      path: "/course~abc/lesson~abc",
      isProContent: true,
    });
    mocks.invalidate.mockClear();
    expect(
      (
        await api("save", {
          title: "New Title",
          slug: "forged",
          eggheadLessonId: 88,
          primaryTagId: "foreign",
          publishedAt: 1,
          state: "deleted",
        })
      ).status,
    ).toBe(200);
    expect(fields("lesson")).toMatchObject({
      slug: "new-title~abc",
      state: "published",
      publishedAt,
      eggheadLessonId: 10,
    });
    expect(fields("lesson").primaryTagId).toBeUndefined();
    expect(mocks.invalidate).toHaveBeenCalledWith("/lesson~abc");
    expect(mocks.invalidate).toHaveBeenCalledWith("/new-title~abc");
    expect((await api("save", { visibility: "private" })).status).toBe(200);
    expect(documents.has("lesson")).toBe(false);
    expect((await api("save", { visibility: "public" })).status).toBe(200);
    expect(documents.get("lesson")).toMatchObject({ id: "lesson", eggheadLessonId: 10 });
    mocks.remove.mockClear();
    await updatePost(edit(), "unpublish");
    expect(mocks.remove).toHaveBeenCalledWith("lesson");
    expect(documents.has("lesson")).toBe(false);
    expect(fields("lesson")).toMatchObject({ state: "draft", publishedAt: null });
    expect((await api("publish", { visibility: "public" })).status).toBe(200);
    expect(documents.has("lesson")).toBe(true);
    expect((await api("archive")).status).toBe(200);
    expect(fields("lesson")).toMatchObject({ state: "archived", publishedAt: null });
    expect(documents.has("lesson")).toBe(false);
    expect(links()).toHaveLength(1);
    expect(mocks.invalidate).toHaveBeenCalledWith("/posts", "layout");
  });

  it.each(["publishedAt", "published_at"])(
    "restores the imported %s after archive and republish",
    async (key) => {
      const original = "2020-03-04T05:06:07.000Z";
      Object.assign(fields("lesson"), { state: "published", [key]: original });
      await updatePost(edit(), "archive");
      expect(fields("lesson")).toMatchObject({
        state: "archived",
        firstPublishedAt: original,
        publishedAt: null,
        published_at: null,
      });
      expect(documents.has("lesson")).toBe(false);
      expect((await api("save", { firstPublishedAt: "2026-01-01" })).status).toBe(200);
      expect(documents.has("lesson")).toBe(false);
      await updatePost(edit(), "publish");
      expect(fields("lesson")).toMatchObject({ publishedAt: original, published_at: original });
      expect(documents.get("lesson")?.published_at_timestamp).toBe(Date.parse(original));
    },
  );

  it("keeps private imported posts hidden when only the title changes", async () => {
    Object.assign(fields("lesson"), { state: "published", visibilityState: "private" });
    expect((await api("save", { title: "Private lesson" })).status).toBe(200);
    expect(fields("lesson").visibilityState).toBe("private");
    expect(documents.has("lesson")).toBe(false);
  });

  it("checks ownership before edits or deletion and hides a deleted lesson in its parent", async () => {
    link("course", "lesson");
    await updatePost(edit(), "publish");
    signIn("other");
    expect((await api("create")).status).toBe(400);
    expect((await api("publish")).status).toBe(401);
    await expect(deletePost("lesson")).rejects.toThrow("Unauthorized");
    const request = () =>
      new NextRequest("https://builder.test/api/posts?id=lesson", { method: "DELETE" });
    expect((await DELETE(request())).status).toBe(401);
    expect(documents.has("lesson")).toBe(true);
    signIn();
    expect((await DELETE(request())).status).toBe(200);
    expect(resource("lesson")?.deletedAt).toBeInstanceOf(Date);
    expect(documents.has("lesson")).toBe(false);
    expect(links()).toHaveLength(1);
    expect((await getPost("course"))?.resources).toEqual([]);
    expect(documents.get("course")?.id).toBe("course");
  });

  it("retains the deleted course, its ordered outline and tags while hiding it from readers and search", async () => {
    seed("section", "lesson", {}, "section");
    link("course", "section", 1);
    link("section", "lesson", 2);
    link("course", "lesson", 3);
    rows(tag).push({ ...defaults, id: "topic", fields: { name: "React" } });
    rows(contentResourceTag).push({
      ...defaults,
      contentResourceId: "course",
      tagId: "topic",
      position: 0,
    });
    await updatePost(edit(), "publish");
    await updatePost(edit("course"));
    expect(documents.get("course")?._tags).toEqual(["React"]);
    expect(documents.get("lesson")?.path).toBe("/course~abc/lesson~abc");
    const outline = structuredClone(links());
    const tags = structuredClone(rows(contentResourceTag));
    await deletePost("course");
    expect(resource("course")?.deletedAt).toBeInstanceOf(Date);
    expect(fields("course")).toMatchObject({
      state: "deleted",
      title: "course",
      eggheadPlaylistId: 20,
    });
    expect(links()).toEqual(outline);
    expect(rows(contentResourceTag)).toEqual(tags);
    expect(mocks.remove).toHaveBeenCalledWith("course");
    expect(documents.has("course")).toBe(false);
    expect(documents.get("lesson")).toMatchObject({ path: "/lesson~abc", parentResources: [] });
    expect(await getPost("course")).toBeNull();
    expect(await getPostTags("course")).toEqual([]);
    for (const posts of [await getAllPosts(), await getAllPostsForUser("writer")]) {
      expect(posts.map((post) => post.id)).toEqual(["lesson", "next"]);
    }
  });

  it.each(["article", "podcast"])("never marks a standalone %s as paid in search", async (type) => {
    Object.assign(fields("lesson"), { postType: type, freeAccess: false });
    await updatePost(edit(), "publish");
    expect(documents.get("lesson")?.isProContent).toBe(false);
  });

  it.each([true, false])("preserves standalone playback when is_pro_content is %s", async (paid) => {
    Object.assign(fields("lesson"), { state: "published", is_pro_content: paid });
    delete fields("lesson").access;
    expect(requiresAccess(false)).toBe(paid);
    await updatePost({ id: "lesson", fields: { title: "Edited title" } });
    expect(fields("lesson")).toMatchObject({ title: "Edited title", is_pro_content: paid });
    expect(requiresAccess(false)).toBe(paid);
  });

  it("keeps imported paid playback when the editor corrects stale free access to pro", async () => {
    Object.assign(fields("lesson"), { state: "published", access: "free", is_pro_content: true });
    expect(requiresAccess(false)).toBe(true);
    const before = accessFields();
    await updatePost(edit("lesson", { access: "pro" }));
    // The editor was shown "pro", so it's no choice, and every mark stays as it was.
    expect(before).toEqual({ access: "free", is_pro_content: true });
    expect(accessFields()).toEqual(before);
    expect(requiresAccess(false)).toBe(true);
    expect(documents.get("lesson")?.isProContent).toBe(true);
  });

  it("keeps a new free standalone draft free on save, and lets its author make it paid", async () => {
    fields("lesson").access = "free";
    await updatePost(edit("lesson", { access: "free" }));
    expect(fields("lesson").access).toBe("free");
    await updatePost(edit("lesson", { access: "pro" }), "publish");
    expect(requiresAccess(false)).toBe(true);
  });

  it.each([
    ["only the title", {}, {}],
    ["with the access that was shown", { body: "new" }, { access: "free" }],
  ] as const)("does not put a mark on an unmarked standalone lesson: %s", async (_, text, shown) => {
    fields("lesson").state = "published";
    delete fields("lesson").access;
    expect((await getPost("lesson"))?.fields.access).toBe("free");
    const before = structuredClone(fields("lesson"));
    await updatePost({ id: "lesson", fields: { title: "Edited title", ...text, ...shown } });
    expect(fields("lesson")).toEqual({
      ...before,
      ...text,
      title: "Edited title",
      slug: "edited-title~abc",
      visibilityState: "public",
      firstPublishedAt: expect.any(String),
      publishedAt: expect.any(String),
      published_at: expect.any(String),
    });
    expect(requiresAccess(false)).toBe(false);
  });

  it.each([
    { markers: {}, expected: "free" },
    { markers: { visibility: "private" }, expected: "pro" },
    { markers: { freeForever: false }, expected: "pro" },
    { markers: { access: "pro", freeForever: true }, expected: "pro" },
    { markers: { accessState: " PUBLIC ", access: "pro" }, expected: "free" },
  ])("preserves course access on save with $markers", async ({ markers, expected }) => {
    delete fields("course").access;
    Object.assign(fields("course"), markers);
    expect(courseAccessFromFields(fields("course"))).toBe(expected);
    // The editor sends back what it was shown.
    const access = (await getPost("course"))?.fields.access;
    expect(access).toBe(expected);
    const { visibility } = fields("course");
    await updatePost(edit("course", { title: "Edited course", visibility, access }));
    expect(fields("course").title).toBe("Edited course");
    expect(courseAccessFromFields(fields("course"))).toBe(expected);
  });

  it("keeps the learner's imported course, nested paid lesson and free preview rules", async () => {
    seed("section", "lesson", {}, "section");
    link("course", "section");
    link("section", "lesson");
    Object.assign(fields("course"), { accessState: "pro", access: "free" });
    Object.assign(fields("lesson"), { is_pro_content: true, access: "free", freeForever: true });
    // The course was paid, so "free" is a choice, and counts.
    await updatePost(edit("course", { access: "free" }));
    expect(courseAccessFromFields(fields("course"))).toBe("free");
    await updatePost(edit("course", { access: "pro" }));
    expect(courseAccessFromFields(fields("course"))).toBe("pro");
    expect((await api("publish")).status).toBe(200);
    expect(requiresAccess(true)).toBe(true);
    expect(documents.get("lesson")).toMatchObject({
      isProContent: true,
      path: "/course~abc/lesson~abc",
    });
    expect((await api("save", { access: "free" })).status).toBe(200);
    expect(requiresAccess(true)).toBe(false);
    expect(documents.get("lesson")?.freeForever).toBe(true);
    await deletePost("course");
    expect(documents.get("lesson")?.path).toBe("/lesson~abc");
    expect(resource("lesson")).toBeDefined();
  });

  // Live runs the old mode, which writes to Rails as well.
  describe.each(["new", "old"])("tells egghead.io, in the %s mode,", (mode) => {
    const old = mode === "old";
    const page = { id: "lesson", slug: "lesson~abc" };
    beforeEach(() => {
      seedSectionAndTags();
      rows(contentResourceTag).push({
        ...defaults,
        contentResourceId: "lesson",
        tagId: "topic",
        position: 0,
      });
      mocks.refreshWeb.mockReset();
      if (old) useRails();
      // Only while the row is there, and before Rails hears of it.
      mocks.pagesBeforeDelete.mockImplementation(async (id: string) =>
        resource(id) && !legacy.endEggheadLesson.mock.calls.length ? [page] : [],
      );
    });
    const savers: Record<(typeof TELLS_EGGHEAD)[number], () => Promise<unknown>> = {
      writePostUpdateToDatabase: () => updatePost(edit("lesson", { title: "Renamed" }), "publish"),
      updatePostTags: async () => {
        // The route answers a failed write with a 500.
        if ((await bulk(rows(tag).slice(1, 2))).status !== 200) throw new Error("write failed");
      },
      addTagToPost: () => addTagToPost("lesson", "other"),
      setPrimaryTagToPost: () => setPrimaryTagToPost("lesson", "topic"),
      removeTagFromPost: () => removeTagFromPost("lesson", "topic"),
      writePostInstructor: async () => {
        signIn("staff", "admin");
        await updatePostInstructor("lesson", "next");
      },
      addResourceToResource: add,
      updateResourcePosition: () => updateResourcePosition(move),
      updateResourcePositions: () => updateResourcePositions([move]),
      removePostFromCoursePost: remove,
      removeSection: () => removeSection("section", "/posts"),
      deletePostFromDatabase: () => deletePost("lesson"),
    };
    const lesson = [["lesson"]];
    const both = [["course", "next"]];
    const told: Record<string, unknown[]> = {
      // The address follows the title, so the old one goes along.
      writePostUpdateToDatabase: [["lesson"], ["lesson~abc"]],
      addResourceToResource: [["course"]],
      updateResourcePosition: both,
      updateResourcePositions: both,
      // Nothing leads from the course to a lesson that was taken out.
      removePostFromCoursePost: [["course", "lesson"]],
      // The old mode removes the row, so its pages were read before.
      removeSection: old ? [["section"], [], [page]] : [["section"]],
      deletePostFromDatabase: old ? [["lesson"], ["lesson~abc"], [page]] : lesson,
    };

    const stored = () => JSON.stringify(tables.map(rows));

    it.each(TELLS_EGGHEAD)("once, after it's stored: %s", async (name) => {
      if (name !== "addResourceToResource") link("course", "lesson");
      const before = stored();
      let then = before;
      mocks.refreshWeb.mockImplementation(() => {
        then = stored();
      });
      await savers[name]();
      expect(mocks.refreshWeb.mock.calls).toEqual([told[name] ?? lesson]);
      expect(then).not.toBe(before);
    });

    it.each(TELLS_EGGHEAD)("nothing when the write fails: %s", async (name) => {
      failWrites = true;
      const entered = name === "writePostUpdateToDatabase" || name === "deletePostFromDatabase";
      const reason = entered ? failed("write failed") : "write failed";
      await expect(savers[name]()).rejects.toThrow(reason);
      expect(mocks.refreshWeb).not.toHaveBeenCalled();
    });
  });

  it("tells egghead.io about a save although Rails failed after it", async () => {
    seedSectionAndTags();
    useRails();
    link("course", "lesson");
    /** The save, and the call to Rails that fails in it. */
    const failsLate = async (save: () => Promise<unknown>, rails: { mock: { calls: unknown[] } }) => {
      mocks.refreshWeb.mockReset();
      const before = rails.mock.calls.length;
      await save().catch(() => {});
      expect(rails.mock.calls.length, save.toString()).toBeGreaterThan(before);
      expect(mocks.refreshWeb, save.toString()).toHaveBeenCalledTimes(1);
    };
    const down = new Error("Rails is down");
    legacy.createEggheadLessonVersion.mockRejectedValue(down);
    await failsLate(
      () => updatePost(edit("lesson", { title: "Renamed" })),
      legacy.createEggheadLessonVersion,
    );
    expect(fields("lesson").title).toBe("Renamed");
    const tags = legacy.writeLegacyTaggingsToEgghead.mockRejectedValue(down);
    await failsLate(() => addTagToPost("lesson", "topic"), tags);
    await failsLate(() => removeTagFromPost("lesson", "topic"), tags);
    await failsLate(() => bulk(rows(tag).slice(0, 1)), tags);
    const http = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", http);
    await failsLate(remove, http);
    await failsLate(add, http);
    legacy.eggheadPgQuery.mockRejectedValue(down);
    await failsLate(() => updateResourcePositions([move]), legacy.eggheadPgQuery);
  });

  describe("changing the instructor with Rails", () => {
    const credit = {
      ...defaults,
      id: "credit",
      userId: "writer",
      contentId: "lesson",
      contributionTypeId: "author",
      active: true,
    };
    const state = () => [resource("lesson")?.createdById, rows(contentContributions)[0]?.userId];
    beforeEach(() => {
      useRails();
      signIn("staff", "admin");
      fields("lesson").state = "published";
      rows(contentContributions).push({ ...credit });
    });

    it.each(["post", "lesson"])("moves the record of a %s along, and search follows", async (type) => {
      Object.assign(resource("lesson") ?? {}, { type });
      // The new index takes only posts. The old one has its own tests.
      await updatePostInstructor("lesson", "next");
      expect(state()).toEqual(["next", "next"]);
      expect(legacy.syncEggheadResourceInstructor.mock.calls).toEqual([["lesson", "next"]]);
      if (type === "post") expect(documents.get("lesson")?.instructorNames).toEqual(["next"]);
      else expect(documents.size).toBe(0);
    });

    it("puts the new person into the old index, not a coauthor", async () => {
      // First by id. Only the post as it is after the change says who leads it.
      rows(contentContributions).push({ ...credit, id: "a", userId: "coauthor" });
      vi.stubEnv("BUILDER_CB_INDEX", undefined);
      documents.set("10", { id: "10", type: "lesson", instructor_name: "Old Teacher" });
      legacy.getEggheadResource.mockResolvedValue({ id: 10 });
      legacy.getEggheadUserProfile.mockImplementation(async (id?: string) => ({
        id: 7,
        instructor: { full_name: `Teacher ${id}` },
      }));
      await updatePostInstructor("lesson", "next");
      expect(documents.get("10")?.instructor_name).toBe("Teacher next");
    });

    const logged = () => vi.mocked(console.error).mock.lastCall?.[0];

    it("changes nothing here when Rails refuses, and doesn't say more than that", async () => {
      legacy.syncEggheadResourceInstructor.mockRejectedValue(new Error("Rails is down"));
      await expect(updatePostInstructor("lesson", "next")).rejects.toThrow("Rails is down");
      expect(state()).toEqual(["writer", "writer"]);
      expect(logged()).toBe(
        "Instructor next for post lesson: nothing changed here, egghead.io may have",
      );
      expect(mocks.refreshWeb).not.toHaveBeenCalled();
      expect(documents.size).toBe(0);
    });

    it("doesn't ask Rails when it couldn't go on itself", async () => {
      rows(contentContributions).push({
        ...credit,
        id: "other",
        userId: "other",
        contributionTypeId: "instructor",
      });
      await expect(updatePostInstructor("lesson", "next")).rejects.toThrow("several teachers");
      rows(contentContributions).pop();
      authorType = undefined;
      await expect(updatePostInstructor("lesson", "next")).rejects.toThrow("contribution type");
      expect(legacy.syncEggheadResourceInstructor).not.toHaveBeenCalled();
      expect(state()).toEqual(["writer", "writer"]);
    });

    it("says so when the post is gone after the change", async () => {
      mocks.refreshWeb.mockImplementation(() => {
        Object.assign(resource("lesson") ?? {}, { deletedAt: new Date() });
      });
      await updatePostInstructor("lesson", "next");
      expect(logged()).toBe("Post lesson has a new instructor, but not in search");
    });

    it("changes both or neither, and says what Rails has by then", async () => {
      failUpdate = contentResource;
      await expect(updatePostInstructor("lesson", "next")).rejects.toThrow("write failed");
      expect(state()).toEqual(["writer", "writer"]);
      expect(legacy.syncEggheadResourceInstructor).toHaveBeenCalledTimes(1);
      expect(logged()).toBe(
        "Post lesson: egghead.io was asked to name next as the instructor (it ignores courses). The change failed here, so our row, record and search should still name the one before.",
      );
      expect(mocks.refreshWeb).not.toHaveBeenCalled();
    });

    it("stays changed when search is down", async () => {
      mocks.upsert.mockRejectedValue(new Error("index offline"));
      await updatePostInstructor("lesson", "next");
      expect(state()).toEqual(["next", "next"]);
      expect(mocks.refreshWeb.mock.calls).toEqual([[["lesson"]]]);
    });
  });

  it("tells egghead.io nothing when Rails refuses before the save", async () => {
    useRails();
    legacy.updateEggheadLesson.mockRejectedValue(new Error("Rails is down"));
    legacy.endEggheadLesson.mockRejectedValue(new Error("Rails is down"));
    await expect(updatePost(edit("lesson", { title: "Renamed" }))).rejects.toThrow(failed("Rails is down"));
    await expect(deletePost("lesson")).rejects.toThrow(failed("Rails is down"));
    expect(fields("lesson").title).toBe("lesson");
    expect(mocks.refreshWeb).not.toHaveBeenCalled();
  });

  it("tells egghead.io about a save although search failed, and nothing about a refused one", async () => {
    mocks.refreshWeb.mockReset();
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await expect(updatePost(edit(), "publish")).rejects.toThrow(
      "Your changes were saved, but finishing the update failed.",
    );
    expect(mocks.refreshWeb).toHaveBeenCalledTimes(1);
    mocks.refreshWeb.mockReset();
    signIn("other");
    await expect(updatePost(edit())).rejects.toThrow("Unauthorized");
    await expect(deletePost("lesson")).rejects.toThrow("Unauthorized");
    await expect(add()).rejects.toThrow("Unauthorized");
    expect(mocks.refreshWeb).not.toHaveBeenCalled();
  });

  it("replaces tags atomically, rolls back a failed pointer update and clears the final tag", async () => {
    const topic = {
      ...defaults,
      id: "topic",
      type: "topic",
      fields: {
        id: 1,
        name: "Test",
        label: null,
        description: null,
        slug: "test",
      },
    };
    rows(tag).push(topic);
    await updatePost(edit(), "publish");
    expect((await bulk([topic, topic])).status).toBe(200);
    expect(rows(contentResourceTag)).toHaveLength(1);
    expect(fields("lesson").primaryTagId).toBe("topic");
    failUpdate = contentResource;
    expect((await bulk([])).status).toBe(500);
    expect(rows(contentResourceTag)).toHaveLength(1);
    expect(fields("lesson").primaryTagId).toBe("topic");
    failUpdate = undefined;
    expect((await bulk([])).status).toBe(200);
    expect(rows(contentResourceTag)).toHaveLength(0);
    expect(fields("lesson").primaryTagId).toBeNull();
    expect(documents.get("lesson")).toMatchObject({ _tags: [], primaryTagId: null });
  });

  it("replays a failed refresh without duplicating an edge, then removes the last parent", async () => {
    await updatePost(edit(), "publish");
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await expect(add()).rejects.toThrow("index offline");
    await add();
    expect(links()).toHaveLength(1);
    expect(documents.get("lesson")?.path).toBe("/course~abc/lesson~abc");
    await remove();
    expect(links()).toHaveLength(0);
    expect(documents.get("lesson")?.path).toBe("/lesson~abc");
  });

  it("refuses a foreign nested destination before committing the first valid move", async () => {
    seed("foreign", "lesson", {}, "section");
    const foreign = resource("foreign");
    if (!foreign) throw new Error("Missing section");
    foreign.createdById = "other";
    link("course", "lesson");
    const original = structuredClone(links());
    await expect(updateResourcePositions([
      { ...move, children: [{ ...move, parentResourceId: "foreign" }] },
    ])).rejects.toThrow("Unauthorized");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(links()).toEqual(original);
    expect(documents.size).toBe(0);
  });

  it("returns committed nested ordering and refreshes both sides of the move", async () => {
    seed("section", "lesson", {}, "section");
    seed("sibling", "lesson");
    link("course", "lesson");
    link("course", "sibling", 1);
    link("next", "section");
    await updatePost(edit(), "publish");
    const batch = [
      {
        ...move,
        currentParentResourceId: "next",
        resourceId: "section",
        position: 0,
        children: [{ ...move, parentResourceId: "section" }],
      },
    ];
    expect(await updateResourcePositions(batch)).toBe(true);
    expect(links()).toContainEqual(
      expect.objectContaining({ resourceOfId: "section", resourceId: "lesson", position: 2 }),
    );
    expect(documents.get("lesson")?.path).toBe("/next~abc/lesson~abc");
    expect(documents.get("sibling")?.path).toBe("/course~abc/sibling~abc");
    await removeSection("section", "/posts");
    expect(documents.get("lesson")?.path).toBe("/lesson~abc");
    expect(resource("section")?.deletedAt).toBeInstanceOf(Date);
    expect((await getPost("next"))?.resources).toEqual([]);
    expect(documents.get("next")?.id).toBe("next");
  });

  it("logs a staged index failure without failing the committed legacy lesson save", async () => {
    vi.stubEnv("BUILDER_CB_POSTS", "false");
    Object.assign(fields("lesson"), { state: "published" });
    legacy.determineEggheadLessonState.mockResolvedValueOnce("published");
    legacy.determineEggheadVisibilityState.mockResolvedValueOnce("public");
    legacy.determineEggheadAccess.mockResolvedValueOnce(true);
    legacy.updateEggheadLesson.mockResolvedValueOnce(undefined);
    legacy.createEggheadLessonVersion.mockResolvedValueOnce(undefined);
    legacy.getEggheadUserProfile.mockResolvedValueOnce({ id: 77 });
    const failure = new Error("index offline");
    mocks.upsert.mockRejectedValueOnce(failure);
    const saved = await updatePost(edit("lesson", { title: "Legacy edit", state: "published" }));
    expect(legacy.updateEggheadLesson).toHaveBeenCalledWith(
      expect.objectContaining({ eggheadLessonId: 10, title: "Legacy edit" }),
    );
    expect(saved.fields.title).toBe("Legacy edit");
    expect(fields("lesson").title).toBe("Legacy edit");
    expect(console.error).toHaveBeenCalledWith("Error in upsertPostToTypeSense", failure);
  });

  it("reports staged save, device and removal failures even after the CB write commits", async () => {
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await expect(updatePost(edit(), "publish")).rejects.toThrow(
      "Your changes were saved, but finishing the update failed.",
    );
    expect(fields("lesson").state).toBe("published");
    expect(documents.has("lesson")).toBe(true);
    mocks.remove.mockRejectedValueOnce(new Error("index offline"));
    const result = await api("unpublish");
    expect(result.status).toBe(500);
    expect(await result.json()).toMatchObject({ code: "post_saved_update_incomplete" });
    expect(documents.has("lesson")).toBe(false);
    mocks.remove.mockRejectedValueOnce(new Error("index offline"));
    await expect(deletePost("lesson")).rejects.toThrow(failed("index offline"));
    expect(resource("lesson")?.deletedAt).toBeInstanceOf(Date);
  });

  it("pauses publication and structure independently and still allows device reads", async () => {
    await getPost("lesson");
    const before = structuredClone(fields("lesson"));
    vi.stubEnv("BUILDER_PUBLISHING_PAUSED", "true");
    await expect(updatePost(edit(), "publish")).rejects.toThrow(failed("Publishing paused"));
    await expect(deletePost("lesson")).rejects.toThrow(failed("Publishing paused"));
    expect((await api("publish")).status).toBe(500);
    expect((await bulk([])).status).toBe(500);
    expect(fields("lesson")).toEqual(before);
    await add();
    vi.stubEnv("BUILDER_PUBLISHING_PAUSED", "false");
    vi.stubEnv("BUILDER_STRUCTURE_PAUSED", "true");
    await updatePost(edit(), "publish");
    await expect(add()).rejects.toThrow("Structure writes paused");
    await expect(remove()).rejects.toThrow("Structure writes paused");
    await expect(updateResourcePosition(move)).rejects.toThrow("Structure writes paused");
    await expect(updateResourcePositions([move])).rejects.toThrow("Structure writes paused");
    expect(links()).toHaveLength(1);
    expect((await GET(new NextRequest("https://builder.test/api/posts?slug=lesson"))).status).toBe(200);
  });

  it("refuses a missing or paused staged index before writing", async () => {
    const before = structuredClone(fields("lesson"));
    vi.stubEnv("BUILDER_CB_INDEX", undefined);
    await expect(updatePost(edit())).rejects.toThrow(failed("indexing required"));
    vi.stubEnv("BUILDER_CB_INDEX", "true");
    vi.stubEnv("BUILDER_INDEX_PAUSED", "true");
    await expect(add()).rejects.toThrow("indexing paused");
    expect(fields("lesson")).toEqual(before);
    expect(links()).toHaveLength(0);
  });
});

describe.each(["the old mode", "the new mode"])("the address of a lesson's code, in %s,", (mode) => {
  it("stays through every save, and is in each version", async () => {
    if (mode === "the old mode") useRails();
    const codeUrl = "https://codesandbox.io/s/example";
    fields("lesson").body = "First";
    // Somebody has the form open when the address comes in, and saves it afterwards.
    const early = await getPost("lesson");
    fields("lesson").codeUrl = codeUrl;
    const now = await getPost("lesson");
    expect(now?.fields.codeUrl).toBe(codeUrl);
    for (const [body, post] of [["Second", early], ["Third", now]] as const) {
      const form = { ...post?.fields, codeUrl: post?.fields.codeUrl ?? "", body };
      await saveOnScreen(PostUpdateSchema.parse({ id: "lesson", fields: form }));
      expect(fields("lesson")).toMatchObject({ body, codeUrl });
    }
    // Nobody can point it elsewhere with a save.
    await api("save", { body: "Fourth", codeUrl: "https://elsewhere.example.test" });
    expect(fields("lesson")).toMatchObject({ body: "Fourth", codeUrl });
    expect(versions().slice(-3).map((version) => version.fields)).toEqual(
      ["Second", "Third", "Fourth"].map((body) => expect.objectContaining({ body, codeUrl })),
    );
  });
});

describe("when search fails for one after a saved change", () => {
  /** The change fails for it at once. All others take a moment, longer than that. */
  function breaks(broken: string) {
    const slowly = (write: () => unknown) => async (id: string) => {
      if (id === broken) throw new Error(`${broken} is broken`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return write();
    };
    mocks.upsert.mockImplementation((doc: Row) =>
      slowly(() => documents.set(String(doc.id), doc))(String(doc.id)),
    );
    mocks.remove.mockImplementation((id: string) => slowly(() => documents.delete(id))(id));
  }
  const coursesOf = (id: string) => documents.get(id)?.parentResources;
  const inCourse = [expect.objectContaining({ id: "course" })];
  beforeEach(async () => {
    fields("lesson").state = "published";
    seed("first", "lesson");
    link("course", "first");
    link("course", "lesson", 1);
    await saveOnScreen(edit("course"));
    expect([coursesOf("first"), coursesOf("lesson")]).toEqual([inCourse, inCourse]);
  });

  it("a deleted course's lessons are still told", async () => {
    breaks("course");
    await expect(deleteOnScreen("course")).rejects.toThrow("course is broken");
    expect(resource("course")?.deletedAt).toBeInstanceOf(Date);
    expect([coursesOf("first"), coursesOf("lesson")]).toEqual([[], []]);
  });

  it("every course of a deleted lesson still gets its turn", async () => {
    link("next", "lesson");
    breaks("course");
    await expect(deleteOnScreen("lesson")).rejects.toThrow("course is broken");
    expect(resource("lesson")?.deletedAt).toBeInstanceOf(Date);
    expect([documents.has("lesson"), documents.has("next")]).toEqual([false, true]);
  });

  it("the course a lesson moved to still gets its turn", async () => {
    breaks("first");
    await expect(updateResourcePosition(move)).rejects.toThrow("first is broken");
    expect(coursesOf("lesson")).toEqual([expect.objectContaining({ id: "next" })]);
  });

  it("a lesson that left its course is still told", async () => {
    breaks("first");
    await expect(remove()).rejects.toThrow("first is broken");
    expect(coursesOf("lesson")).toEqual([]);
  });

  it("a section that left its course is still told", async () => {
    seed("section", "lesson", {}, "section");
    seed("nested", "lesson");
    link("course", "section", 2);
    link("section", "nested");
    await saveOnScreen(edit("course"));
    expect(coursesOf("nested")).toEqual(inCourse);
    breaks("first");
    await expect(
      removePostFromCoursePost({ resourceOfId: "course", postId: "section" }),
    ).rejects.toThrow("first is broken");
    expect(coursesOf("nested")).toEqual([]);
  });

  describe("goes from quick to slow, so that being cut off costs least", () => {
    /** Which posts search was told about, in order, and what the first one came after. */
    let told: string[];
    let before: { invalidated: unknown[]; web: unknown[] } | undefined;
    beforeEach(async () => {
      seed("section", "lesson", {}, "section");
      seed("nested", "lesson");
      link("course", "section", 2);
      link("section", "nested");
      await saveOnScreen(edit("course"));
      mocks.invalidate.mockClear();
      mocks.refreshWeb.mockClear();
      told = [];
      before = undefined;
      const tell = (id: string) => {
        before ??= {
          invalidated: mocks.invalidate.mock.calls.map(([name]) => name),
          web: mocks.refreshWeb.mock.calls.flat(2),
        };
        told.push(id);
      };
      mocks.upsert.mockImplementation((doc: Row) => tell(String(doc.id)));
      mocks.remove.mockImplementation((id: string) => tell(id));
    });

    it("a deleted section's course is invalidated before any lesson is refreshed", async () => {
      await removeSection("section", "/posts");
      expect(before?.invalidated).toEqual(expect.arrayContaining(["section", "course"]));
      expect(before?.web).toEqual(["section"]);
      expect(told).toEqual(["nested", "course"]);
    });

    it("a deleted lesson goes before its course", async () => {
      await deleteOnScreen("lesson");
      expect(before?.invalidated).toEqual(expect.arrayContaining(["lesson", "course"]));
      expect(told).toEqual(["lesson", "course"]);
    });

    it("a section is still finished when its courses can't be looked up", async () => {
      const write = mocks.transaction.getMockImplementation();
      mocks.transaction.mockImplementationOnce(async (run) => {
        const result = await write?.(run);
        failLinks = true;
        return result;
      });
      await expect(removeSection("section", "/posts")).rejects.toThrow("lookup failed");
      expect(resource("section")?.deletedAt).toBeInstanceOf(Date);
      expect(told).toEqual(["nested"]);
    });

    it.each<[string, () => Promise<unknown>, string[], string[]]>([
      ["a removed lesson", remove, ["course", "lesson"], ["lesson", "first", "nested"]],
      [
        "a removed section's lesson",
        () => removePostFromCoursePost({ resourceOfId: "course", postId: "section" }),
        ["course", "section"],
        ["nested", "first", "lesson"],
      ],
      [
        "a lesson that is added",
        () => {
          seed("added", "lesson");
          return addResourceToResource({ parentResourceId: "course", resource: { id: "added" } });
        },
        ["course"],
        ["added", "first", "lesson", "added", "nested"],
      ],
      [
        "a lesson that moves",
        () => updateResourcePosition(move),
        ["course", "next"],
        ["lesson", "first", "nested", "lesson"],
      ],
      [
        "a lesson that moves in a batch",
        () => updateResourcePositions([move]),
        ["course", "next"],
        ["lesson", "first", "nested", "lesson"],
      ],
      [
        "nobody, when only the order changes,",
        () => updateResourcePosition({ ...move, parentResourceId: "course" }),
        ["course"],
        ["first", "lesson", "nested"],
      ],
    ])("%s goes before the others, and after the pages", async (_, act, web, order) => {
      await act();
      expect(before?.web).toEqual(web);
      expect(before?.invalidated).toContain("course");
      expect(told).toEqual(order);
    });
  });

  it("reports the first failure of several", async () => {
    mocks.upsert.mockImplementation(async (doc: Row) => {
      throw new Error(`${doc.id} is broken`);
    });
    mocks.remove.mockImplementation(async (id: string) => {
      throw new Error(`${id} stays`);
    });
    await expect(deleteOnScreen("course")).rejects.toThrow("course stays");
  });
});
