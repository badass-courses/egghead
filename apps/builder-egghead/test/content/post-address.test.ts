// Which address a post has under a new title. The same through the publishing tools, on a
// real database, is in test/switchb/whole-way.test.ts.
import { describe, expect, it } from "vitest";

import { updatePostSlug } from "@/lib/posts/utils";

const under = (id: string, fields: object) =>
  updatePostSlug({ id, fields: { title: "Old words", ...fields } }, "New words");

describe("the address under a new title", () => {
  it.each([
    ["published", { state: "published" }],
    ["published, with its visibility", { state: "published", visibility: "public" }],
    ["published, without a visibility", { state: "published", visibility: null }],
    ["without a state, which egghead.io shows", {}],
    ["retired", { state: "retired" }],
    ["archived", { state: "archived" }],
    ["taken back", { state: "draft", firstPublishedAt: "2026-01-01T00:00:00.000Z" }],
    ["taken back before that date was kept", { state: "draft", publishedAt: "2026-01-01" }],
    ["taken back, with the oldest date", { state: "draft", published_at: "2026-01-01" }],
  ])("stays once the post has been public: %s", (_, fields) => {
    const slugUnder = (id: string, slug: string) => under(id, { ...fields, slug });
    expect(slugUnder("lesson_1", "old-words")).toBe("old-words");
    expect(slugUnder("post_0123456789abcdef", "old-words~abc12")).toBe("old-words~abc12");
    // egghead.io looks for exactly five characters at the very end.
    expect(slugUnder("post_abc123", "old-words~abc123")).toBe("old-words~abc123");
    expect(slugUnder("post_abc12", "old-words~abc12-x")).toBe("old-words~abc12-x");
    // This one it finds under any words.
    expect(slugUnder("post_abc12", "old-words~abc12")).toBe("new-words~abc12");
  });

  it.each(["unlisted", "private"])("stays when no list may show the post: %s", (visibility) => {
    const slug = "old-words~abc12";
    const live = { state: "published", slug };
    expect(under("post_abc12", { ...live, visibility })).toBe(slug);
    expect(
      under("post_abc12", { state: "draft", firstPublishedAt: "2026-01-01", slug, visibility }),
    ).toBe(slug);
    expect(under("post_abc12", { state: "draft", slug, visibility })).toBe("new-words~abc12");
    // The same save can change who sees it.
    const closed = { id: "post_abc12", fields: { title: "Old words", ...live, visibility } };
    const open = { id: "post_abc12", fields: { title: "Old words", ...live } };
    const sent = { visibility: "public" };
    expect(updatePostSlug(closed, "New words", sent)).toBe("new-words~abc12");
    expect(updatePostSlug(open, "New words", { visibility })).toBe(slug);
    // The old site's mark closes a post just the same.
    expect(under("post_abc12", { ...live, ...sent, visibilityState: visibility })).toBe(slug);
    expect(updatePostSlug(open, "New words", { ...sent, visibilityState: visibility })).toBe(slug);
  });

  it("takes the ending egghead.io looks for", () => {
    expect(under("post_abc12", { state: "published", slug: "old~words~abc12" })).toBe(
      "new-words~abc12",
    );
  });

  it("follows the title of a draft that was never public", () => {
    const draft = { state: "draft", firstPublishedAt: null, publishedAt: null, published_at: null };
    expect(under("post_0123456789abcdef", { ...draft, slug: "old-words~abc12" })).toBe(
      "new-words~abc12",
    );
    expect(under("lesson_1", { ...draft, slug: "old-words" })).toMatch(/^new-words~[0-9a-z]+$/);
    // Nor when it was put into the archive, which writes the empty dates.
    expect(
      under("post_0123456789abcdef", { ...draft, state: "archived", slug: "old-words~abc12" }),
    ).toBe("new-words~abc12");
  });

  it("isn't changed by spaces around the title", () => {
    const old = { id: "a", fields: { title: "Old words ", state: "draft", slug: "first-address" } };
    expect(updatePostSlug(old, " Old words")).toBe("first-address");
  });

  it.each([undefined, null, ""])("is made for a post that has none: %s", (slug) => {
    expect(under("post_abc12", { state: "published", slug })).toMatch(/^new-words~[0-9a-z]+$/);
    expect(updatePostSlug({ id: "a", fields: { title: "Same", slug } }, "Same")).toMatch(/^same~/);
  });
});
