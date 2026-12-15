import { getTableName, type SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * instructor-invite-completed must leave an invited instructor able to sign in:
 * one builder row, created already carrying the Rails id of the egghead user
 * resolved for the accepted invite email, and every later write on that row.
 *
 * The harness replays the handler the way Inngest 3.54 does without
 * checkpointing (StepMode.Async): every invocation re-runs the body from the
 * top, completed steps return their memoized (JSON round-tripped) results, and
 * at most one new step runs before the invocation ends.
 */

type Row = { id: string; email: string; name: string; legacyRailsUserId: string | null };
type Handler = (ctx: {
  event: { data: Record<string, string> };
  step: { run: <T>(name: string, fn: () => Promise<T>) => Promise<T> };
  notificationProvider: Record<string, (input: unknown) => Promise<unknown>>;
}) => Promise<unknown>;

const h = vi.hoisted(() => ({
  handler: undefined as unknown,
  usersById: new Map<string, { id: string; email: string; name: string; legacyRailsUserId: string | null }>(),
  userInsertSql: [] as string[],
  memberships: [] as Record<string, unknown>[],
  profiles: [] as Record<string, unknown>[],
  inviteUpdates: [] as Record<string, unknown>[],
  invite: null as unknown,
  lookups: [] as unknown[],
  roleGrants: vi.fn(async (_userId: string, _role: string) => undefined),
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
vi.mock("@/lib/users", () => ({ addRoleToUser: h.roleGrants }));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/mysql2");
  const { getTableName: tableName } = await import("drizzle-orm");
  const { users } = await import("../../src/db/schema");
  const sqlOnly = drizzle.mock();
  type Table = Parameters<typeof tableName>[0];
  const record = (values: unknown): Record<string, unknown> =>
    typeof values === "object" && values !== null ? Object.fromEntries(Object.entries(values)) : {};
  // A users insert honours the unique keys MySQL enforces: primary key, email
  // and legacyRailsUserId. With ON DUPLICATE KEY UPDATE a clash changes nothing.
  const insertUser = (values: Record<string, unknown>, onDuplicate: boolean) => {
    const id = String(values["id"]);
    const email = String(values["email"]);
    const fields = record(values["fields"]);
    const legacy = typeof fields["legacyRailsUserId"] === "string" ? fields["legacyRailsUserId"] : null;
    const clash = [...h.usersById.values()].some(
      (row) => row.id === id || row.email === email || (legacy !== null && row.legacyRailsUserId === legacy),
    );
    if (clash) {
      if (onDuplicate) return;
      throw new Error("ER_DUP_ENTRY");
    }
    h.usersById.set(id, { id, email, name: String(values["name"]), legacyRailsUserId: legacy });
  };
  return {
    courseBuilderAdapter: {},
    db: {
      query: {
        invites: { findFirst: async () => h.invite },
        users: {
          findFirst: async ({ where }: { where: SQL }) => {
            const [id] = sqlOnly.select().from(users).where(where).toSQL().params;
            const row = typeof id === "string" ? h.usersById.get(id) : undefined;
            return row ? { email: row.email, legacyRailsUserId: row.legacyRailsUserId } : undefined;
          },
        },
      },
      insert: (table: Table) => {
        const name = tableName(table);
        return {
          values: (values: unknown) => {
            const row = record(values);
            if (name === tableName(users)) {
              return {
                onDuplicateKeyUpdate: async (config: Parameters<ReturnType<ReturnType<typeof sqlOnly.insert>["values"]>["onDuplicateKeyUpdate"]>[0]) => {
                  h.userInsertSql.push(sqlOnly.insert(users).values({ id: "x", email: "x" }).onDuplicateKeyUpdate(config).toSQL().sql);
                  insertUser(row, true);
                },
              };
            }
            // Membership and profile: a primary-key clash with ON DUPLICATE KEY
            // UPDATE changes nothing, as in MySQL.
            const into = name.endsWith("OrganizationMembership") ? h.memberships : name.endsWith("Profile") ? h.profiles : null;
            return {
              onDuplicateKeyUpdate: async () => {
                if (into && !into.some((existing) => existing["id"] === row["id"])) into.push(row);
              },
            };
          },
        };
      },
      update: (table: Table) => ({
        set: (values: unknown) => ({
          where: async () => {
            if (tableName(table).endsWith("Invite")) h.inviteUpdates.push(record(values));
          },
        }),
      }),
    },
  };
});

import { users } from "../../src/db/schema";
import {
  builderUserIdForInvite,
  classifyEggheadLookup,
  inviteDerivedId,
  railsUserIdForInvite,
} from "../../src/lib/invites/invite-rails-identity";
import "../../src/inngest/functions/instructor-invite-completed";

const INVITE_ID = "invite_abc";
const EMAIL = "new.instructor@example.test";
const RAILS_ID = 424242;
const USERS = getTableName(users);

class EndOfInvocation extends Error {}

/** Replays the handler until it finishes, as Inngest does without checkpointing. */
async function runLikeInngest(eventData: Record<string, string> = {}) {
  const captured = h.handler;
  if (typeof captured !== "function") throw new Error("instructor-invite-completed handler not captured");
  const handler: Handler = async (ctx) => Reflect.apply(captured, undefined, [ctx]);
  const memo = new Map<string, unknown>();
  const executed: string[] = [];
  for (let invocation = 0; invocation < 40; invocation++) {
    let ranOne = false;
    try {
      const result = await handler({
        event: {
          data: {
            inviteId: INVITE_ID,
            email: EMAIL,
            firstName: "New",
            lastName: "Instructor",
            twitter: "",
            bluesky: "",
            website: "",
            bio: "",
            profileImageUrl: "https://res.cloudinary.com/x.png",
            ...eventData,
          },
        },
        step: {
          run: async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
            if (memo.has(name)) return memo.get(name) as T;
            if (ranOne) throw new EndOfInvocation();
            ranOne = true;
            const output = await fn();
            const stored: unknown = output === undefined ? null : JSON.parse(JSON.stringify(output));
            memo.set(name, stored);
            executed.push(name);
            throw new EndOfInvocation();
          },
        },
        notificationProvider: {
          createChannel: async () => ({ channel: { id: "C1" } }),
          inviteToChannel: async () => ({}),
          postEphemeral: async () => ({}),
        },
      });
      return { result, executed, invocations: invocation + 1 };
    } catch (error) {
      if (!(error instanceof EndOfInvocation)) throw Object.assign(error instanceof Error ? error : new Error(String(error)), { executed });
    }
  }
  throw new Error("handler never finished");
}

beforeEach(() => {
  vi.clearAllMocks();
  h.usersById.clear();
  h.userInsertSql = [];
  h.memberships = [];
  h.profiles = [];
  h.inviteUpdates = [];
  h.invite = { inviteState: "VERIFIED", acceptedEmail: EMAIL, invitedById: "admin_1" };
  h.egghead.getEggheadUserByEmail.mockImplementation(async () => ({ id: RAILS_ID, email: EMAIL }));
  h.egghead.createEggheadUser.mockResolvedValue(undefined);
  h.egghead.createEggheadInstructor.mockResolvedValue(77);
  h.egghead.addInstructorRoleToEggheadUser.mockResolvedValue(undefined);
  h.egghead.addRevenueSplitToEggheadInstructor.mockResolvedValue(undefined);
});

const userIdsWritten = () => [
  ...h.roleGrants.mock.calls.map(([userId]) => userId),
  ...h.memberships.map((m) => m["userId"]),
  ...h.profiles.map((p) => p["userId"]),
  ...h.inviteUpdates.map((u) => u["userId"]),
];

describe("identity rules", () => {
  it("railsUserIdForInvite returns a canonical id only for the matching email", () => {
    expect(railsUserIdForInvite({ id: 42, email: EMAIL }, EMAIL)).toBe("42");
    expect(railsUserIdForInvite({ id: "42", email: EMAIL }, EMAIL)).toBe("42");
    expect(railsUserIdForInvite({ id: 42, email: " New.Instructor@Example.Test " }, EMAIL)).toBe("42");
    for (const bad of [null, "42", { email: EMAIL }, { id: 0, email: EMAIL }, { id: -4, email: EMAIL }, { id: 4.2, email: EMAIL }, { id: Number.MAX_SAFE_INTEGER + 1, email: EMAIL }, { id: "042", email: EMAIL }, { id: "abc", email: EMAIL }, { id: 42 }, { id: 42, email: "someone.else@example.test" }]) {
      expect(railsUserIdForInvite(bad, EMAIL)).toBeNull();
    }
  });

  it("classifyEggheadLookup: found, missing only when Rails names no user, refuse otherwise", () => {
    expect(classifyEggheadLookup({ id: 42, email: EMAIL }, EMAIL)).toEqual({ kind: "found", railsUserId: "42" });
    expect(classifyEggheadLookup({}, EMAIL)).toEqual({ kind: "missing" });
    for (const refuse of [null, undefined, [], "", { id: null }, { email: EMAIL }, { error: "boom" }, { id: 42, email: "someone.else@example.test" }, { id: "0042", email: EMAIL }, { id: 42 }, { id: -1, email: EMAIL }]) {
      expect(classifyEggheadLookup(refuse, EMAIL)).toEqual({ kind: "refuse" });
    }
  });

  it("builderUserIdForInvite is stable per invite, distinct across invites and UUID-shaped", () => {
    expect(builderUserIdForInvite(INVITE_ID)).toBe(builderUserIdForInvite(INVITE_ID));
    expect(builderUserIdForInvite(INVITE_ID)).not.toBe(builderUserIdForInvite("invite_abd"));
    const ids = new Set([builderUserIdForInvite(INVITE_ID), inviteDerivedId(INVITE_ID, "organization-membership"), inviteDerivedId(INVITE_ID, "instructor-profile")]);
    expect(ids.size).toBe(3);
    expect(builderUserIdForInvite(INVITE_ID)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("instructor-invite-completed under Inngest replay", () => {
  it("creates one builder row carrying the Rails id, and every later write uses that same row", async () => {
    const { executed, invocations } = await runLikeInngest();
    const id = builderUserIdForInvite(INVITE_ID);
    expect([...h.usersById.values()]).toEqual([
      { id, email: EMAIL, name: "New Instructor", legacyRailsUserId: String(RAILS_ID) },
    ]);
    const written = userIdsWritten();
    expect(written).toHaveLength(4);
    expect(new Set(written)).toEqual(new Set([id]));
    expect(invocations).toBeGreaterThan(executed.length);
    expect(h.userInsertSql[0]).toContain("on duplicate key update");
  });

  it("resolves the Rails identity before creating the builder user", async () => {
    const { executed } = await runLikeInngest();
    expect(executed.indexOf("attempt to get egghead user")).toBeLessThan(executed.indexOf("create builder user for invite"));
    expect(executed.indexOf("create builder user for invite")).toBeLessThan(executed.indexOf("add contributor role to user"));
  });

  it("grants Rails rows only to the checked Rails id", async () => {
    await runLikeInngest();
    expect(h.egghead.createEggheadInstructor).toHaveBeenCalledWith(expect.objectContaining({ userId: String(RAILS_ID), email: EMAIL }));
    expect(h.egghead.addInstructorRoleToEggheadUser).toHaveBeenCalledWith({ userId: String(RAILS_ID) });
    expect(h.egghead.createEggheadUser).not.toHaveBeenCalled();
  });

  it("creates the Rails user only when Rails has none for the email, then uses it", async () => {
    let created = false;
    h.egghead.createEggheadUser.mockImplementation(async () => {
      created = true;
    });
    h.egghead.getEggheadUserByEmail.mockImplementation(async () => (created ? { id: 99, email: EMAIL } : {}));
    await runLikeInngest();
    expect(h.egghead.createEggheadUser).toHaveBeenCalledWith(EMAIL);
    expect(h.usersById.get(builderUserIdForInvite(INVITE_ID))?.legacyRailsUserId).toBe("99");
  });

  it.each([
    ["another person's email", { id: RAILS_ID, email: "someone.else@example.test" }],
    ["a non-canonical id", { id: "0042", email: EMAIL }],
    ["an id with no email", { id: RAILS_ID }],
    ["a null id", { id: null, email: EMAIL }],
    ["an email with no id", { email: EMAIL }],
    ["an error body", { error: "boom" }],
    ["nothing (null)", null],
  ])("stops on a lookup naming %s: no Rails user created, no builder row, no grants", async (_label, user) => {
    h.egghead.getEggheadUserByEmail.mockResolvedValue(user);
    await expect(runLikeInngest()).rejects.toThrow("egghead user does not match the invite");
    expect(h.egghead.createEggheadUser).not.toHaveBeenCalled();
    expect(h.usersById.size).toBe(0);
    expect(userIdsWritten()).toHaveLength(0);
    expect(h.egghead.createEggheadInstructor).not.toHaveBeenCalled();
    expect(h.egghead.addInstructorRoleToEggheadUser).not.toHaveBeenCalled();
  });

  it("stops when a created Rails user still can't be found, leaving no builder row", async () => {
    h.egghead.getEggheadUserByEmail.mockResolvedValue({});
    await expect(runLikeInngest()).rejects.toThrow("Failed to find/create egghead user");
    expect(h.usersById.size).toBe(0);
    expect(h.egghead.createEggheadInstructor).not.toHaveBeenCalled();
  });

  it("leaves no builder row when the Rails lookup fails", async () => {
    h.egghead.getEggheadUserByEmail.mockRejectedValue(new Error("Failed to get egghead user: 503"));
    await expect(runLikeInngest()).rejects.toThrow("503");
    expect(h.usersById.size).toBe(0);
  });

  it("uses the stored invite, not the event, when the event names another email", async () => {
    await runLikeInngest({ email: "attacker@example.test" });
    expect(h.egghead.getEggheadUserByEmail).toHaveBeenCalledWith(EMAIL);
    expect(h.egghead.getEggheadUserByEmail).not.toHaveBeenCalledWith("attacker@example.test");
    expect([...h.usersById.values()].map((row) => row.email)).toEqual([EMAIL]);
  });

  it("retried inserts create no second user, membership or profile", async () => {
    await runLikeInngest();
    await runLikeInngest();
    expect(h.usersById.size).toBe(1);
    expect(h.memberships.map((m) => m["id"])).toEqual([inviteDerivedId(INVITE_ID, "organization-membership")]);
    expect(h.profiles.map((p) => p["id"])).toEqual([inviteDerivedId(INVITE_ID, "instructor-profile")]);
  });

  it.each([
    ["an existing builder account already has the email", { id: "existing-user", email: EMAIL, name: "x", legacyRailsUserId: null }],
    ["another builder user already holds the Rails id", { id: "migrated-user", email: "older@example.test", name: "x", legacyRailsUserId: String(RAILS_ID) }],
  ])("refuses when %s: that row is untouched and nothing is granted", async (_label, row: Row) => {
    h.usersById.set(row.id, { ...row });
    await expect(runLikeInngest()).rejects.toThrow("does not carry the invited identity");
    expect([...h.usersById.values()]).toEqual([row]);
    expect(userIdsWritten()).toHaveLength(0);
    expect(h.egghead.createEggheadInstructor).not.toHaveBeenCalled();
  });

  it("refuses an invite that isn't verified", async () => {
    h.invite = { inviteState: "INITIATED", acceptedEmail: EMAIL, invitedById: "admin_1" };
    await expect(runLikeInngest()).rejects.toThrow("No valid invite found");
    expect(h.egghead.getEggheadUserByEmail).not.toHaveBeenCalled();
    expect(h.usersById.size).toBe(0);
  });
});

it("the users table name used by the fake database is the real one", () => {
  expect(USERS).toMatch(/User$/);
});
