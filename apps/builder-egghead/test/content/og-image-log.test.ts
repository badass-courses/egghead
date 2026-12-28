import { afterEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ post: vi.fn(), person: vi.fn(), drawn: vi.fn() }));
vi.mock("@/db", () => ({
  db: { query: { contentResource: { findFirst: io.post }, users: { findFirst: io.person } } },
}));
vi.mock("next/og", () => ({
  ImageResponse: class extends Response {
    constructor(element: unknown) {
      super("picture");
      io.drawn(element);
    }
  },
}));

import { GET } from "../../src/app/api/og/[slug]/route";

const NAME = "Ada Example";
const EMAIL = "ada@example.test";

afterEach(() => vi.restoreAllMocks());

it("draws the instructor's name, and logs neither it nor their email address", async () => {
  io.post.mockResolvedValue({
    id: "post_1",
    type: "post",
    createdById: "user_1",
    fields: { title: "A lesson", postType: "lesson" },
    resources: [],
  });
  io.person.mockResolvedValue({ name: NAME, email: EMAIL, image: "https://example.test/ada.png" });
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => undefined),
  );
  const response = await GET(new Request("https://builder.test/api/og/a-lesson"), {
    params: Promise.resolve({ slug: "a-lesson" }),
  });
  expect(response.status).toBe(200);
  expect(JSON.stringify(io.drawn.mock.calls)).toContain(NAME);
  const written = JSON.stringify(logs.flatMap((log) => log.mock.calls));
  expect(written).toContain("A lesson");
  expect(written).not.toContain(NAME);
  expect(written).not.toContain(EMAIL);
});
