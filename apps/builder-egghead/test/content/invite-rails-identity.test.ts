import { getTableName, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  event: { data: Record<string, string | undefined> };
  step: { run: <T>(name: string, fn: () => Promise<T>) => Promise<T> };
  notificationProvider: Record<string, (input: unknown) => Promise<unknown>>;
}) => Promise<unknown>;

const h = vi.hoisted(() => ({
  handler: undefined as unknown,
  suppressed: vi.fn(),
  transaction: vi.fn(),
  slack: vi.fn(),
  pg: vi.fn(),
  author: vi.fn(),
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
vi.hoisted(() => {
  if (!process.env.SWITCHB_REHEARSAL)
    vi.doMock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: h.pg, getEggheadPostgresClient: h.pg }));
});
vi.mock("@/coursebuilder/erasure-suppression", () => ({ isSuppressedRecipient: h.suppressed }));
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
      transaction: h.transaction,
      query: {
        invites: { findFirst: async () => h.invite },
        users: {
          findFirst: async ({ where }: { where: SQL }) => {
            const [id] = sqlOnly.select().from(users).where(where).toSQL().params;
            if (process.env.EGGHEAD_BUILDER_CB_JOBS === "true") return h.author(id);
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

import { invites, organizationMemberships, profiles, roles, userRoles, users } from "../../src/db/schema";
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
async function runLikeInngest(
  eventData: Record<string, string | undefined> = {},
  memo = new Map<string, unknown>(),
) {
  const captured = h.handler;
  if (typeof captured !== "function") throw new Error("instructor-invite-completed handler not captured");
  const handler: Handler = async (ctx) => Reflect.apply(captured, undefined, [ctx]);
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
          sendNotification: h.slack,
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
  vi.stubEnv("EGGHEAD_BUILDER_CB_JOBS", undefined);
  vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", undefined);
  vi.stubEnv("EGGHEAD_BUILDER_INVITE_SLACK", undefined);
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

  it("a created Rails user that appears after a lag is found on retry, with one sign-in email", async () => {
    let created = false;
    h.egghead.createEggheadUser.mockImplementation(async () => {
      created = true;
    });
    let lagged = false;
    h.egghead.getEggheadUserByEmail.mockImplementation(async () => {
      if (!created) return {};
      if (!lagged) {
        lagged = true;
        return {};
      }
      return { id: 99, email: EMAIL };
    });
    const memo = new Map<string, unknown>();
    await expect(runLikeInngest({}, memo)).rejects.toThrow("not visible yet");
    await runLikeInngest({}, memo);
    expect(h.egghead.createEggheadUser).toHaveBeenCalledTimes(1);
    expect(h.usersById.get(builderUserIdForInvite(INVITE_ID))?.legacyRailsUserId).toBe("99");
  });

  it("keeps only the lookup classification in step state, never the Rails response", async () => {
    h.egghead.getEggheadUserByEmail.mockImplementation(async () => ({
      id: RAILS_ID,
      email: EMAIL,
      name: "New Instructor",
      subscription: { stripe_customer_id: "cus_private123" },
    }));
    const memo = new Map<string, unknown>();
    await runLikeInngest({}, memo);
    expect(memo.get("attempt to get egghead user")).toEqual({ kind: "found", railsUserId: String(RAILS_ID) });
    const state = JSON.stringify([...memo.entries()].filter(([name]) => name.includes("egghead user")));
    for (const secret of [EMAIL, "cus_private123", "New Instructor"]) expect(state).not.toContain(secret);
  });

  it("a retried lookup after creating the Rails user never sends the sign-in email again", async () => {
    let created = false;
    h.egghead.createEggheadUser.mockImplementation(async () => {
      created = true;
    });
    let failNextCreatedLookup = true;
    h.egghead.getEggheadUserByEmail.mockImplementation(async () => {
      if (!created) return {};
      if (failNextCreatedLookup) {
        failNextCreatedLookup = false;
        throw new Error("Failed to get egghead user: 503");
      }
      return { id: 99, email: EMAIL };
    });
    const memo = new Map<string, unknown>();
    await expect(runLikeInngest({}, memo)).rejects.toThrow("503");
    await runLikeInngest({}, memo);
    expect(h.egghead.createEggheadUser).toHaveBeenCalledTimes(1);
    expect(memo.get("look up created egghead user")).toEqual({ kind: "found", railsUserId: "99" });
    expect(h.usersById.get(builderUserIdForInvite(INVITE_ID))?.legacyRailsUserId).toBe("99");
  });

  it("retries when a created Rails user isn't visible yet, leaving no builder row", async () => {
    h.egghead.getEggheadUserByEmail.mockResolvedValue({});
    const memo = new Map<string, unknown>();
    await expect(runLikeInngest({}, memo)).rejects.toThrow("Created egghead user is not visible yet");
    expect(memo.has("look up created egghead user")).toBe(false);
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("CourseBuilder invite completion", () => {
  const user = {
    id: "user", email: EMAIL, emailVerified: new Date(),
    name: "Old Name", image: "https://res.cloudinary.com/old.png",
  };
  const verified = {
    id: INVITE_ID, inviteState: "VERIFIED", inviteEmail: EMAIL, acceptedEmail: EMAIL,
    confirmedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    invitedById: "admin", userId: user.id,
  };
  type Table = Parameters<typeof getTableName>[0];
  type RecordRow = Record<string, unknown>;
  const rows = new Map<Table, RecordRow[]>();
  const writes = vi.fn();
  const userUpdate = vi.fn();
  let interruption: "before commit" | "after commit" | undefined;
  let inactiveGrant = false;

  beforeEach(() => {
    if (!process.env.SWITCHB_REHEARSAL) vi.stubGlobal("fetch", vi.fn());
    vi.stubEnv("EGGHEAD_BUILDER_CB_JOBS", "true");
    vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", "true");
    h.suppressed.mockResolvedValue(false);
    h.author.mockResolvedValue({ id: user.id, fields: { slackChannelId: "C1" } });
    h.slack.mockResolvedValue({ ok: true });
    interruption = undefined;
    inactiveGrant = false;
    rows.clear();
    rows.set(invites, [verified]);
    rows.set(users, [user]);
    rows.set(roles, [{ id: "role", name: "contributor", active: true }]);
    // Each table contains the matching rows. Stage all changes until commit,
    // including a failure after all inserts but before the final state change.
    h.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map(rows);
      const result = await work({
        select: () => ({
          from: (table: Table) => ({
            where: () => {
              const matches = pending.get(table) ?? [];
              const locked = { for: () => matches };
              return Object.assign([...matches], locked, { limit: () => locked });
            },
          }),
        }),
        insert: (table: Table) => ({
          values: (row: RecordRow) => {
            writes(table);
            if (pending.has(table)) throw new Error("duplicate");
            pending.set(table, [table === userRoles && inactiveGrant ? { ...row, active: false } : row]);
          },
        }),
        update: (table: Table) => ({
          set: (values: RecordRow) => ({
            where: (where: SQL) => {
              if (table === users) userUpdate(where);
              if (table === invites && interruption === "before commit") throw new Error("connection lost");
              pending.set(table, (pending.get(table) ?? []).map(row => ({ ...row, ...values })));
              return { rowsAffected: 1 };
            },
          }),
        }),
      });
      for (const [table, records] of pending) rows.set(table, records);
      if (interruption === "after commit") throw new Error("lost result");
      return result;
    });
  });

  afterEach(() => {
    for (const fn of [...(process.env.SWITCHB_REHEARSAL ? [] : [fetch]), h.pg, h.roleGrants, ...Object.values(h.egghead)]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(h.usersById.size).toBe(0);
  });

  it("saves the submitted display name and photo on the bound user", async () => {
    await runLikeInngest({ firstName: "  New ", lastName: " Instructor  " });
    const { drizzle } = await import("drizzle-orm/mysql2");
    const [where] = userUpdate.mock.calls[0] ?? [];
    expect(drizzle.mock().select().from(users).where(where).toSQL().params).toEqual([user.id]);
    expect(rows.get(users)).toEqual([
      { ...user, name: "New Instructor", image: "https://res.cloudinary.com/x.png" },
    ]);
  });

  it.each([undefined, "  ", "invalid", "https://other.example.test/image.png"])(
    "keeps the existing photo for %s and trims a single name",
    async (profileImageUrl) => {
      await runLikeInngest({ firstName: "  New ", lastName: " ", profileImageUrl });
      expect(rows.get(users)).toEqual([{ ...user, name: "New" }]);
    },
  );

  it("keeps the existing name when only a photo is supplied", async () => {
    await runLikeInngest({ firstName: undefined, lastName: " " });
    expect(rows.get(users)).toEqual([{ ...user, image: "https://res.cloudinary.com/x.png" }]);
  });

  it("recovers the bound user after a lost completion result and checkpoints Slack separately", async () => {
    vi.stubEnv("EGGHEAD_BUILDER_INVITE_SLACK", "true");
    const memo = new Map<string, unknown>();
    // Commit the transaction, then lose its result before Inngest can save it.
    interruption = "after commit";
    await expect(runLikeInngest({}, memo)).rejects.toThrow("lost result");
    interruption = undefined;
    expect(rows.get(invites)).toMatchObject([{ inviteState: "COMPLETED", userId: user.id }]);
    expect(h.slack).not.toHaveBeenCalled();

    vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", "false");
    await expect(runLikeInngest({}, memo)).rejects.toMatchObject({ name: "RetryAfterError" });
    expect(h.slack).not.toHaveBeenCalled();
    vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", "true");
    await runLikeInngest({}, memo);
    expect(memo.get("Complete CB instructor invite")).toBe(user.id);
    expect(h.author).toHaveBeenCalledWith(user.id);
    expect(h.slack).toHaveBeenCalledWith({ channel: "C1", text: "Instructor onboarding completed." });
    expect(memo.has("Notify existing instructor channel")).toBe(true);
    expect((await runLikeInngest({}, memo)).executed).toEqual([]);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(userUpdate).toHaveBeenCalledOnce();
    expect(writes).toHaveBeenCalledTimes(3);
  });

  it("commits only one grant after interruption and sends optional Slack once across replays", async () => {
    vi.stubEnv("EGGHEAD_BUILDER_INVITE_SLACK", "true");
    interruption = "before commit";
    await expect(runLikeInngest()).rejects.toThrow("connection lost");
    expect(rows.get(invites)).toEqual([verified]);
    expect(rows.get(users)).toEqual([user]);
    expect(rows.has(userRoles)).toBe(false);
    expect(rows.has(organizationMemberships)).toBe(false);
    expect(rows.has(profiles)).toBe(false);
    expect(h.slack).not.toHaveBeenCalled();
    interruption = undefined;
    writes.mockClear();
    const memo = new Map<string, unknown>();
    await runLikeInngest({}, memo);
    await runLikeInngest({}, memo);
    expect(writes).toHaveBeenCalledTimes(3);
    expect(rows.get(userRoles)).toEqual([{ userId: user.id, roleId: "role", active: true }]);
    expect(rows.get(organizationMemberships)).toMatchObject([
      { id: inviteDerivedId(INVITE_ID, "organization-membership"), userId: user.id, role: "instructor" },
    ]);
    expect(rows.get(profiles)).toMatchObject([
      { id: inviteDerivedId(INVITE_ID, "instructor-profile"), userId: user.id, type: "instructor" },
    ]);
    expect(rows.get(invites)).toMatchObject([{ inviteState: "COMPLETED", userId: user.id }]);
    expect(h.slack).toHaveBeenCalledOnce();
    expect(h.slack).toHaveBeenCalledWith(expect.objectContaining({ channel: "C1" }));
  });

  it("pauses before any transaction and keeps onboarding Slack off when invites resume", async () => {
    vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", "false");
    const memo = new Map<string, unknown>();
    await expect(runLikeInngest({}, memo)).rejects.toMatchObject({ name: "RetryAfterError", retryAfter: "900" });
    expect(h.transaction).not.toHaveBeenCalled();
    expect(memo.size).toBe(0);
    vi.stubEnv("EGGHEAD_BUILDER_INSTRUCTOR_INVITES", "true");
    expect((await runLikeInngest({}, memo)).result).toEqual({ inviteId: INVITE_ID });
    expect(rows.get(invites)).toMatchObject([{ inviteState: "COMPLETED", userId: user.id }]);
    expect(writes).toHaveBeenCalledTimes(3);
    expect(h.slack).not.toHaveBeenCalled();
    expect(h.author).not.toHaveBeenCalled();
  });

  it("does not create or fall back to another Slack channel", async () => {
    vi.stubEnv("EGGHEAD_BUILDER_INVITE_SLACK", "true");
    h.author.mockResolvedValue({ id: user.id, fields: {} });
    await runLikeInngest();
    expect(h.author).toHaveBeenCalledOnce();
    expect(h.slack).not.toHaveBeenCalled();
  });

  it.each([
    { inviteState: "INITIATED" }, { confirmedAt: null }, { canceledAt: new Date() },
    { userId: null }, { userId: "someone-else" }, { expiresAt: null }, { expiresAt: new Date(0) },
    { acceptedEmail: "other@example.test" }, { id: INVITE_ID.toUpperCase() },
  ])("refuses an invalid or unbound invite %o", async overrides => {
    rows.set(invites, [{ ...verified, ...overrides }]);
    await expect(runLikeInngest()).rejects.toThrow("requires review");
    expect(writes).not.toHaveBeenCalled();
  });

  it("rejects a mismatched event, ambiguous or missing account, and suppressed identity", async () => {
    await expect(runLikeInngest({ email: "other@example.test" })).rejects.toThrow("requires review");
    for (const matches of [[], [user, user], [{ ...user, emailVerified: null }],
      [{ ...user, email: "different@example.test" }], [{ ...user, email: "néw.instructor@example.test" }]]) {
      rows.set(users, matches);
      await expect(runLikeInngest()).rejects.toThrow("requires review");
    }
    rows.set(users, [user]);
    h.suppressed.mockResolvedValue(true);
    await expect(runLikeInngest()).rejects.toThrow("requires review");
    expect(writes).not.toHaveBeenCalled();
  });

  it("holds occupied profiles, memberships and revoked roles before any grant", async () => {
    for (const [table, conflict] of [
      [profiles, { userId: user.id, type: "instructor" }],
      [organizationMemberships, { id: inviteDerivedId(INVITE_ID, "organization-membership") }],
      [userRoles, { userId: user.id, roleId: "role", active: false }],
    ] as const) {
      rows.set(table, [conflict]);
      await expect(runLikeInngest()).rejects.toThrow("requires review");
      rows.delete(table);
    }
    rows.set(roles, [{ id: "role", name: "contributor", active: false }]);
    await expect(runLikeInngest()).rejects.toThrow("requires review");
    expect(writes).not.toHaveBeenCalled();
  });

  it("rolls back an inactive assignment or suppression during completion", async () => {
    inactiveGrant = true;
    await expect(runLikeInngest()).rejects.toThrow("requires review");
    inactiveGrant = false;
    h.suppressed.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(runLikeInngest()).rejects.toThrow("requires review");
    expect(rows.get(users)).toEqual([user]);
    expect(rows.has(userRoles)).toBe(false);
    expect(rows.get(invites)).toEqual([verified]);
  });
});
