import { describe, expect, it, vi } from "vitest";
import { adoptedOwnerPortal } from "../../src/subscriptions/adopted-portal";

// The owner portal for a Rails team CourseBuilder adopted (team seats S5): web
// proves the database binding before it asks the builder for a session.
const userId = "synthetic_owner";
const sourceId = "41";
const record = (overrides: Record<string, unknown> = {}) => ({
  state: "adopted",
  source: "rails_account_subscription",
  sourceId,
  organizationId: "org_synthetic",
  adoptedAt: 1,
  releasedAt: null,
  closedGrants: [{ id: "grant_synthetic", userId: null }],
  clearedMemberships: [],
  ...overrides,
});
const fields = (handover: unknown = record()) => ({ ownerId: userId, handover });
const closedImport = {
  sourceId,
  grantId: null,
  userId: null,
  email: null,
  name: null,
  userFields: null,
  organizationId: null,
  membershipFields: null,
};
const nativeOwner = (overrides: Record<string, unknown> = {}) => ({
  userId,
  email: "owner@example.invalid",
  name: "Owner Person",
  userFields: {},
  subscriptionFields: fields(),
  merchantCustomerId: "mc_synthetic",
  customerRowId: "mc_synthetic",
  customerId: "cus_synthetic",
  customerUserId: userId,
  ...overrides,
});
function world({
  imported = [closedImport] as unknown[],
  native = [nativeOwner()] as unknown[],
  users = [{ role: "user", fields: {} }] as unknown[],
} = {}) {
  const queries: string[] = [];
  return {
    queries,
    db: {
      execute: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM GrantSubscriptionMap")) return [imported, []];
        if (sql.includes("FROM egghead_Subscription")) return [native, []];
        if (sql.includes("FROM egghead_User WHERE id = ?")) return [users, []];
        throw new Error("unexpected query");
      },
    },
  };
}
const input = {
  userId,
  customerId: "cus_synthetic",
  subscriptionId: "sub_synthetic",
  fields: fields(),
};

describe("adopted team owner portal", () => {
  it("opens the builder's adopted portal for the adopted team's one owner", async () => {
    const open = vi.fn(async () => "https://billing.stripe.com/p/session/synthetic");
    const { db } = world();
    await expect(adoptedOwnerPortal(input, db, open)).resolves.toBe(
      "https://billing.stripe.com/p/session/synthetic",
    );
    expect(open).toHaveBeenCalledWith({
      action: "adopted-portal",
      userId,
      customerId: "cus_synthetic",
      subscriptionId: "sub_synthetic",
    });
    await adoptedOwnerPortal({ ...input, flow: "cancel" }, db, open);
    expect(open).toHaveBeenLastCalledWith({
      action: "adopted-portal",
      userId,
      customerId: "cus_synthetic",
      subscriptionId: "sub_synthetic",
      flow: "cancel",
    });
  });

  it.each([
    ["no handover record", { ownerId: userId }],
    ["a released handover", fields(record({ state: "released", releasedAt: 2 }))],
    ["a malformed handover", fields({ state: "adopted" })],
  ])("never reads or opens anything for a row with %s", async (_, rowFields) => {
    const open = vi.fn();
    const { db, queries } = world();
    await expect(adoptedOwnerPortal({ ...input, fields: rowFields }, db, open)).resolves.toBeNull();
    expect(queries).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  const resolverCases: [string, Record<string, unknown>, unknown[]][] = [
    ["another user", { userId: "someone_else" }, [closedImport]],
    ["no imported map row", {}, []],
    [
      "a released record in the database",
      { subscriptionFields: fields(record({ state: "released", releasedAt: 2 })) },
      [closedImport],
    ],
    [
      "another Rails source",
      { subscriptionFields: fields(record({ sourceId: "42" })) },
      [closedImport],
    ],
    ["a customer on another Stripe customer", { customerId: "cus_other" }, [closedImport]],
    ["a customer row for another user", { customerUserId: "someone_else" }, [closedImport]],
    ["a banned owner flag", { userFields: { isBanned: true } }, [closedImport]],
  ];
  it.each(resolverCases)("refuses when the resolver names %s", async (_, native, imported) => {
    const open = vi.fn();
    const { db } = world({ imported, native: [nativeOwner(native)] });
    await expect(adoptedOwnerPortal(input, db, open)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["a banned role", [{ role: "banned", fields: {} }]],
    [
      "a banned flag stored as text",
      [{ role: "user", fields: JSON.stringify({ isBanned: "true" }) }],
    ],
    // Unreadable fields fail closed instead of throwing out of the portal.
    ["unparseable fields text", [{ role: "user", fields: "{not json" }]],
    ["no user row", []],
    [
      "two user rows",
      [
        { role: "user", fields: {} },
        { role: "user", fields: {} },
      ],
    ],
  ])("refuses %s", async (_, users) => {
    const open = vi.fn();
    const { db } = world({ users });
    await expect(adoptedOwnerPortal(input, db, open)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
});
