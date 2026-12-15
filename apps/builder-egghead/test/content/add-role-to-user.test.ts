import { beforeEach, describe, expect, it, vi } from "vitest";

/** addRoleToUser grants a role once, and says so when the role doesn't exist. */

const h = vi.hoisted(() => ({
  role: undefined as { id: string; name: string } | undefined,
  existing: undefined as unknown,
  inserted: [] as Record<string, unknown>[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: vi.fn() }));
vi.mock("@/db", () => ({
  db: {
    query: {
      roles: { findFirst: async () => h.role },
      userRoles: { findFirst: async () => h.existing },
    },
    insert: () => ({
      values: async (values: Record<string, unknown>) => {
        h.inserted.push(values);
      },
    }),
  },
}));

import { addRoleToUser } from "../../src/lib/users";

beforeEach(() => {
  h.role = { id: "role_contributor", name: "contributor" };
  h.existing = undefined;
  h.inserted = [];
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

describe("addRoleToUser", () => {
  it("grants the role when the user doesn't have it", async () => {
    await addRoleToUser("user_1", "contributor");
    expect(h.inserted).toEqual([expect.objectContaining({ userId: "user_1", roleId: "role_contributor", active: true })]);
  });

  it("does nothing when the user already has it", async () => {
    h.existing = { userId: "user_1", roleId: "role_contributor" };
    await addRoleToUser("user_1", "contributor");
    expect(h.inserted).toEqual([]);
  });

  it("throws when the role row is missing instead of silently granting nothing", async () => {
    h.role = undefined;
    await expect(addRoleToUser("user_1", "contributor")).rejects.toThrow("role contributor does not exist");
    expect(h.inserted).toEqual([]);
  });
});
