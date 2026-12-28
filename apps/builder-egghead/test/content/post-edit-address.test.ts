import { beforeEach, describe, expect, it, vi } from "vitest";
import { postEditPath } from "../../src/lib/posts/edit-path";

/**
 * A rename changes a post's slug, so an editor left open at the slug became a
 * 404 as soon as the save finished. The editor lives at the post's id.
 */

const h = vi.hoisted(() => ({ canManage: true }));
const post = (id: string, slug: string, postType: string) => ({
  id,
  type: "post",
  fields: { title: id, slug, postType },
  resources: [],
});
const posts = [
  post("post_1", "article~1", "article"),
  post("post_2", "course~2", "course"),
  post("post_3", "lesson~3", "lesson"),
];

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/server/auth", () => ({
  getServerAuthSession: async () => ({
    session: { user: { id: "owner" } },
    ability: {
      can: () => true,
      cannot: () => !h.canManage,
    },
  }),
}));
vi.mock("@/lib/posts/read", () => ({
  getPost: async (address: string) =>
    posts.find(({ id, fields }) => id === address || fields.slug === address) ?? null,
  getLatestLessonsForUser: async () => [],
}));
vi.mock("@/db", () => ({ courseBuilderAdapter: {} }));
vi.mock("@/lib/tags-query", () => ({ getEditorTags: async () => [] }));
vi.mock("@/lib/users", () => ({ getCachedEggheadInstructors: async () => [] }));
vi.mock("@/components/app/layout", () => ({ Layout: () => null }));
vi.mock("@/app/(content)/posts/_components/edit-post-client", () => ({
  EditPostClient: () => null,
}));

const { default: page } = await import("@/app/(content)/posts/[slug]/edit/page");
const open = (slug: string, resource?: string) =>
  page({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({ resource }) });

beforeEach(() => {
  h.canManage = true;
});

describe("the editor's address", () => {
  it.each([
    ["a post", "article~1", undefined, "/posts/post_1/edit"],
    ["a course", "course~2", undefined, "/posts/post_2/edit"],
    ["a lesson in a course", "course~2", "lesson~3", "/posts/post_2/edit?resource=post_3"],
    ["a lesson in a course by id", "post_2", "lesson~3", "/posts/post_2/edit?resource=post_3"],
  ])("moves from slug to id: %s", async (_, slug, resource, to) => {
    await expect(open(slug, resource)).rejects.toThrow(`redirect ${to}`);
  });

  it("stays put at the id, so it never redirects twice", async () => {
    await expect(open("post_1")).resolves.toBeTruthy();
    await expect(open("post_2")).resolves.toBeTruthy();
    await expect(open("post_2", "post_3")).resolves.toBeTruthy();
    // Only a course has lessons in context.
    await expect(open("post_1", "lesson~3")).resolves.toBeTruthy();
  });

  it("still sends someone who can't edit to the public page first", async () => {
    h.canManage = false;
    await expect(open("article~1")).rejects.toThrow("redirect /article~1");
    await expect(open("missing")).rejects.toThrow("not found");
  });

  it("is built from ids", () => {
    expect(postEditPath("post_1")).toBe("/posts/post_1/edit");
    expect(postEditPath("post_2", "post_3")).toBe("/posts/post_2/edit?resource=post_3");
  });
});
