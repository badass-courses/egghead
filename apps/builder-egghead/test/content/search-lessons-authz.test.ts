import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findMany: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/db", () => ({
  db: { query: { contentResource: { findMany: mocks.findMany } } },
  courseBuilderAdapter: {},
}));
vi.mock("@/lib/pricing-query", () => ({ getPricingData: vi.fn() }));
import { searchLessons } from "../../src/lib/posts/read";

const role = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const signIn = (id: string, roleName: string) => {
  const user = { id, roles: [role(roleName)] };
  mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([]);
});

describe("searchLessons, the one post reader still exposed as an action, checks its caller", () => {
  it("refuses a signed-out caller without searching", async () => {
    mocks.session.mockResolvedValue({ session: null, ability: getAbility() });
    await expect(searchLessons("react")).rejects.toThrow("Unauthorized");
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("refuses a learner without searching", async () => {
    signIn("learner", "user");
    await expect(searchLessons("react")).rejects.toThrow("Unauthorized");
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("leaves device audit records out of browser results", async () => {
    signIn("editor", "contributor");
    mocks.findMany.mockResolvedValue([
      {
        id: "lesson",
        type: "post",
        createdById: "editor",
        fields: { title: "Lesson", contentMcpAudit: [{ actorLabel: "local" }] },
        createdAt: null,
        updatedAt: null,
        deletedAt: null,
        organizationId: null,
        createdByOrganizationMembershipId: null,
      },
    ]);
    const [post] = await searchLessons("lesson");
    expect(post?.fields).toEqual({ title: "Lesson" });
  });

  it("lets a contributor and an admin search", async () => {
    signIn("alice", "contributor");
    await searchLessons("react");
    signIn("admin-user", "admin");
    await searchLessons("react");
    expect(mocks.findMany).toHaveBeenCalledTimes(2);
  });
});
