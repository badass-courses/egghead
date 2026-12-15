import { getTableName, type SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Invited instructors could not sign in: instructor-invite-completed created
 * their builder row without a Rails id, and the egghead OAuth callback refuses
 * an email match it can't prove by Rails id. The invite flow now stamps the
 * Rails id of the egghead user it resolved for the accepted email.
 */

type Handler = (ctx: {
  event: { data: Record<string, string> };
  step: { run: <T>(name: string, fn: () => Promise<T>) => Promise<T> };
  notificationProvider: Record<string, (input: unknown) => Promise<unknown>>;
}) => Promise<unknown>;

const h = vi.hoisted(() => ({
  handler: undefined as unknown,
  steps: [] as string[],
  updates: [] as { table: string; sql: string; params: unknown[] }[],
  inserts: [] as { table: string; values: unknown }[],
  eggheadUser: null as unknown,
  invite: null as unknown,
  egghead: {
    getEggheadUserByEmail: vi.fn(),
    createEggheadUser: vi.fn(),
    createEggheadInstructor: vi.fn(),
    addInstructorRoleToEggheadUser: vi.fn(),
    addRevenueSplitToEggheadInstructor: vi.fn(),
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/inngest/inngest.server", () => ({
  inngest: {
    createFunction: (_config: unknown, _trigger: unknown, handler: unknown) => {
      h.handler = handler;
      return { handler };
    },
  },
}));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: vi.fn() }));
vi.mock("@/lib/egghead", () => h.egghead);
vi.mock("@/lib/users", () => ({ addRoleToUser: vi.fn(async () => undefined) }));
vi.mock("@/db", async () => {
  const { drizzle: mockDrizzle } = await import("drizzle-orm/mysql2");
  const { getTableName: tableName } = await import("drizzle-orm");
  const sqlOnly = mockDrizzle.mock();
  return {
    courseBuilderAdapter: {},
    db: {
      query: { invites: { findFirst: async () => h.invite } },
      insert: (table: Parameters<typeof tableName>[0]) => ({
        values: async (values: unknown) => {
          h.inserts.push({ table: tableName(table), values });
        },
      }),
      update: (table: Parameters<typeof sqlOnly.update>[0]) => ({
        set: (values: Parameters<ReturnType<typeof sqlOnly.update>["set"]>[0]) => ({
          where: async (where: SQL | undefined) => {
            const query = sqlOnly.update(table).set(values).where(where).toSQL();
            h.updates.push({ table: tableName(table), sql: query.sql, params: query.params });
          },
        }),
      }),
    },
  };
});

import { users } from "../../src/db/schema";
import { railsUserIdForInvite } from "../../src/lib/invites/invite-rails-identity";
import "../../src/inngest/functions/instructor-invite-completed";

const EMAIL = "new.instructor@example.test";
const RAILS_ID = 424242;

const run = () => {
  const captured = h.handler;
  if (typeof captured !== "function") throw new Error("instructor-invite-completed handler not captured");
  const handler: Handler = async (ctx) => Reflect.apply(captured, undefined, [ctx]);
  return handler({
    event: {
      data: {
        inviteId: "invite_abc",
        email: EMAIL,
        firstName: "New",
        lastName: "Instructor",
        twitter: "",
        bluesky: "",
        website: "",
        bio: "",
        profileImageUrl: "https://res.cloudinary.com/x.png",
      },
    },
    step: {
      run: async (name, fn) => {
        h.steps.push(name);
        return fn();
      },
    },
    notificationProvider: {
      createChannel: async () => ({ channel: { id: "C1" } }),
      inviteToChannel: async () => ({}),
      postEphemeral: async () => ({}),
    },
  });
};

// The table prefix comes from NEXT_PUBLIC_APP_NAME, so take the real name.
const USERS = getTableName(users);
const usersUpdates = () => h.updates.filter((u) => u.table === USERS);

beforeEach(() => {
  vi.clearAllMocks();
  h.steps = [];
  h.updates = [];
  h.inserts = [];
  h.invite = { inviteState: "VERIFIED", acceptedEmail: EMAIL, invitedById: "admin_1" };
  h.eggheadUser = { id: RAILS_ID, email: EMAIL };
  h.egghead.getEggheadUserByEmail.mockImplementation(async () => h.eggheadUser);
  h.egghead.createEggheadUser.mockResolvedValue(undefined);
  h.egghead.createEggheadInstructor.mockResolvedValue(77);
  h.egghead.addInstructorRoleToEggheadUser.mockResolvedValue(undefined);
  h.egghead.addRevenueSplitToEggheadInstructor.mockResolvedValue(undefined);
});

describe("railsUserIdForInvite", () => {
  it("returns the Rails id as a canonical string for the matching email", () => {
    expect(railsUserIdForInvite({ id: 42, email: EMAIL }, EMAIL)).toBe("42");
    expect(railsUserIdForInvite({ id: "42", email: EMAIL }, EMAIL)).toBe("42");
    expect(railsUserIdForInvite({ id: 42, email: " New.Instructor@Example.Test " }, EMAIL)).toBe("42");
  });

  it.each([
    ["no user", null],
    ["not an object", "42"],
    ["no id", { email: EMAIL }],
    ["zero", { id: 0, email: EMAIL }],
    ["negative", { id: -4, email: EMAIL }],
    ["fractional", { id: 4.2, email: EMAIL }],
    ["unsafe integer", { id: Number.MAX_SAFE_INTEGER + 1, email: EMAIL }],
    ["leading zero", { id: "042", email: EMAIL }],
    ["non-numeric", { id: "abc", email: EMAIL }],
    ["no email", { id: 42 }],
    ["another person's email", { id: 42, email: "someone.else@example.test" }],
  ])("refuses %s", (_label, user) => {
    expect(railsUserIdForInvite(user, EMAIL)).toBeNull();
  });
});

describe("instructor-invite-completed stamps the resolved Rails id", () => {
  it("writes legacyRailsUserId from the egghead user found for the accepted email, onto the new row only", async () => {
    await run();
    expect(h.egghead.getEggheadUserByEmail).toHaveBeenCalledWith(EMAIL);
    const [stamp, ...rest] = usersUpdates();
    expect(rest).toHaveLength(0);
    expect(stamp?.sql).toBe(
      `update \`${USERS}\` set \`fields\` = JSON_SET(COALESCE(\`${USERS}\`.\`fields\`, JSON_OBJECT()), '$.legacyRailsUserId', ?) where (\`${USERS}\`.\`id\` = ? and \`${USERS}\`.\`legacyRailsUserId\` is null)`,
    );
    expect(stamp?.params[0]).toBe(String(RAILS_ID));
    expect(h.inserts.filter((i) => i.table === USERS)).toHaveLength(1);
  });

  it("stamps after resolving the egghead user and before creating the egghead instructor", async () => {
    await run();
    const order = (name: string) => h.steps.indexOf(name);
    expect(order("link builder user to egghead user")).toBeGreaterThan(order("attempt to get egghead user"));
    expect(order("link builder user to egghead user")).toBeLessThan(order("create egghead instructor"));
  });

  it("uses the egghead user created for a new email", async () => {
    let created = false;
    h.egghead.createEggheadUser.mockImplementation(async () => {
      created = true;
    });
    h.egghead.getEggheadUserByEmail.mockImplementation(async () => (created ? { id: 99, email: EMAIL } : {}));
    await run();
    expect(usersUpdates()[0]?.params[0]).toBe("99");
  });

  it.each([
    ["a different email", { id: RAILS_ID, email: "someone.else@example.test" }],
    ["no id", { email: EMAIL }],
    ["a non-canonical id", { id: "0042", email: EMAIL }],
  ])("stops without stamping or touching Rails when the lookup returns %s", async (_label, user) => {
    h.eggheadUser = user;
    h.egghead.createEggheadUser.mockResolvedValue(undefined);
    await expect(run()).rejects.toThrow("Failed to find/create egghead user");
    expect(usersUpdates()).toHaveLength(0);
    expect(h.egghead.createEggheadInstructor).not.toHaveBeenCalled();
    expect(h.egghead.addInstructorRoleToEggheadUser).not.toHaveBeenCalled();
  });

  it("stamps exactly the builder row the function inserted for this invite", async () => {
    await run();
    const inserted = h.inserts.find((i) => i.table === USERS)?.values;
    const insertedId = typeof inserted === "object" && inserted !== null ? Reflect.get(inserted, "id") : undefined;
    expect(insertedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(usersUpdates()[0]?.params[1]).toBe(insertedId);
    expect(Reflect.get(Object(inserted), "email")).toBe(EMAIL);
  });
});
