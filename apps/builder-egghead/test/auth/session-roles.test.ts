import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findRoles: vi.fn(),
  user: { id: "u1", email: "editor@example.test", name: "Editor", image: null, role: "contributor", fields: { stored: "private" } },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/coursebuilder/erasure-suppression", () => ({ isSuppressedRecipient: async () => false }));
vi.mock("@/coursebuilder/send-email", () => ({ sendAnEmail: vi.fn() }));
vi.mock("@/server/auth-js-adapter", () => ({
  createAuthJsAdapter: () => ({
    getSessionAndUser: async () => ({
      session: { sessionToken: "stored-token", userId: "u1", expires: "2099-01-01" },
      user: mocks.user,
    }),
    getUserByEmail: async () => mocks.user,
  }),
}));
vi.mock("@/db", () => ({
  db: { query: { users: { findMany: async () => [mocks.user] }, userRoles: { findMany: mocks.findRoles } } },
  courseBuilderAdapter: {},
}));
import { userSchema } from "@coursebuilder/core/schemas";
import { decideAccess } from "../../src/server/access-policy";
import { authOptions } from "../../src/server/auth";

const role = (name: string, overrides: { active?: boolean; deletedAt?: Date | null } = {}) => ({
  id: name,
  name,
  description: null,
  active: overrides.active ?? true,
  createdAt: null,
  updatedAt: null,
  deletedAt: overrides.deletedAt ?? null,
});
const assignment = (
  roleRow: ReturnType<typeof role>,
  overrides: { active?: boolean; deletedAt?: Date | null } = {},
) => ({
  userId: "u1",
  roleId: roleRow.id,
  active: overrides.active ?? true,
  deletedAt: overrides.deletedAt ?? null,
  role: roleRow,
});

const session = async () => {
  const stored = await authOptions.adapter?.getSessionAndUser?.("stored-token");
  if (!stored) return null;
  const callback = authOptions.callbacks?.session;
  if (!callback) throw new Error("session callback missing");
  return Reflect.apply(callback, undefined, [stored]);
};
const sessionRoles = async () => {
  const answer = await session();
  return answer ? answer.user.roles.map((r: { name: string }) => r.name) : [];
};
const proxyDecision = (roles: string[]) =>
  decideAccess("/", { signedIn: true, roles, hasBearer: false });

const removed = new Date("2026-12-01");

beforeEach(() => {
  vi.clearAllMocks();
});

it("the session answer holds only what the pages use", async () => {
  const live = role("contributor");
  mocks.findRoles.mockResolvedValue([assignment(live)]);
  const shown = { id: "u1", email: "editor@example.test", name: "Editor", image: null };
  const answer = await session();
  expect(answer).toEqual({
    expires: "2099-01-01",
    user: { ...shown, role: "user", roles: [live] },
  });
  // Every signed-in request parses this answer.
  expect(userSchema.parse(answer.user)).toMatchObject({ id: "u1", email: shown.email });
});

describe("browser sessions only carry active roles (sec-044)", () => {
  it("drops a deleted assignment, so a removed contributor is sent to log in", async () => {
    mocks.findRoles.mockResolvedValue([assignment(role("contributor"), { deletedAt: removed })]);
    const roles = await sessionRoles();
    expect(roles).toEqual([]);
    expect(proxyDecision(roles)).toBe("login");
  });

  it("drops an inactive assignment", async () => {
    mocks.findRoles.mockResolvedValue([assignment(role("contributor"), { active: false })]);
    expect(await sessionRoles()).toEqual([]);
  });

  it("drops a deleted or inactive role even when the assignment is live", async () => {
    mocks.findRoles.mockResolvedValue([
      assignment(role("admin", { deletedAt: removed })),
      assignment(role("contributor", { active: false })),
    ]);
    const roles = await sessionRoles();
    expect(roles).toEqual([]);
    expect(proxyDecision(roles)).toBe("login");
  });

  it("keeps live contributor and admin roles, so editors still get through", async () => {
    mocks.findRoles.mockResolvedValue([
      assignment(role("contributor")),
      assignment(role("admin")),
      assignment(role("retired-role"), { deletedAt: removed }),
    ]);
    const roles = await sessionRoles();
    expect(roles).toEqual(["contributor", "admin"]);
    expect(proxyDecision(roles)).toBe("allow");
  });
});
