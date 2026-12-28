import { beforeEach, expect, it, vi } from "vitest";

/**
 * Deleting a post takes its outline and credits with it, or takes nothing. Its
 * versions always stay, so its text can be recovered. Drizzle writes the SQL and SQLite runs it, transaction included.
 */
const sqlite = process.getBuiltinModule("node:sqlite");
let store = new sqlite.DatabaseSync(":memory:");

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/egghead", () => ({}));
vi.mock("@/lib/posts-new-query", () => ({ usesCourseBuilderPosts: () => false }));
vi.mock("@/lib/posts-version-query", () => ({}));
const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({ removePostFromTypeSense: mocks.search }));
vi.mock("@coursebuilder/video-processing/mux", () => ({}));
vi.mock("@/lib/posts/read", () => ({
  getPost: async (id: string) => ({
    id,
    type: "post",
    createdById: "writer",
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    deletedAt: null,
    currentVersionId: null,
    organizationId: null,
    createdByOrganizationMembershipId: null,
    fields: { title: "Gone", slug: "gone~1", state: "draft", visibility: "public", access: "pro" },
  }),
}));
vi.mock("@planetscale/database", () => {
  class Client {
    async transaction(work: (client: Client) => Promise<unknown>) {
      store.exec("BEGIN");
      try {
        const result = await work(this);
        store.exec("COMMIT");
        return result;
      } catch (error) {
        store.exec("ROLLBACK");
        throw error;
      }
    }
    async execute(sql: string, params: string[]) {
      store.prepare(sql).run(...params);
      return { rowsAffected: 1, insertId: "0" };
    }
  }
  return { Client };
});
vi.mock("@/db", async () => {
  const { Client } = await import("@planetscale/database");
  const { drizzle } = await import("drizzle-orm/planetscale-serverless");
  const schema = await import("@/db/schema");
  return { db: drizzle(new Client({}), { schema }), courseBuilderAdapter: {} };
});

const { deletePostFromDatabase } = await import("@/lib/posts/write-internal");
const { getTableName } = await import("drizzle-orm");
const schema = await import("@/db/schema");
const tables = {
  posts: [getTableName(schema.contentResource), "id"],
  outline: [getTableName(schema.contentResourceResource), "resourceOfId"],
  credits: [getTableName(schema.contentContributions), "contentId"],
  versions: [getTableName(schema.contentResourceVersion), "resourceId"],
} as const;

/** Which posts each table still holds a row for. */
const left = () =>
  Object.fromEntries(
    Object.entries(tables).map(([name, [table, column]]) => [
      name,
      store
        .prepare(`SELECT "${column}" AS id FROM "${table}" ORDER BY 1`)
        .all()
        .map((row) => row["id"]),
    ]),
  );
const all = (ids: string[]) => ({ posts: ids, outline: ids, credits: ids, versions: ids });

beforeEach(() => {
  mocks.search.mockReset();
  vi.stubEnv("BUILDER_PUBLISHING_PAUSED", undefined);
  store = new sqlite.DatabaseSync(":memory:");
  for (const [table, column] of Object.values(tables))
    store.exec(`CREATE TABLE "${table}" ("${column}" TEXT);
      INSERT INTO "${table}" VALUES ('post_gone'), ('post_kept')`);
});

it("deletes the post's own rows and nobody else's, and keeps its versions", async () => {
  await deletePostFromDatabase("post_gone");
  expect(left()).toEqual({ ...all(["post_kept"]), versions: ["post_gone", "post_kept"] });
});

it("keeps every row if one of the deletes fails", async () => {
  store.exec(`CREATE TRIGGER stop BEFORE DELETE ON "${tables.posts[0]}"
    BEGIN SELECT RAISE(ABORT, 'database went away'); END`);
  await expect(deletePostFromDatabase("post_gone")).rejects.toThrow("database went away");
  expect(left()).toEqual(all(["post_gone", "post_kept"]));
  expect(mocks.search).not.toHaveBeenCalled();
});

it("takes the post out of search once it's gone, and is done even if that fails", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let then: unknown;
  mocks.search.mockImplementation(async () => {
    then = left();
    throw new Error("index paused");
  });
  await expect(deletePostFromDatabase("post_gone")).resolves.toBe(true);
  expect(mocks.search.mock.calls).toEqual([[expect.objectContaining({ id: "post_gone" })]]);
  expect(then).toEqual({ ...all(["post_kept"]), versions: ["post_gone", "post_kept"] });
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});
