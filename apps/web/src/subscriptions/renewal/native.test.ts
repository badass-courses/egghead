import { describe, expect, it } from "vitest";
import { renewalRecipient } from "./recipient";
import { compareRenewalParity, dryRunRenewals } from "./dry-run";
import type { RenewalDeps } from "./handler";

const owner = {
  userId: "native_owner",
  email: "owner@example.invalid",
  name: "Owner Person",
  userFields: {},
  subscriptionFields: { ownerId: "native_owner" },
  merchantCustomerId: "mc_synthetic",
  customerRowId: "mc_synthetic",
  customerId: "cus_synthetic",
  customerUserId: "native_owner",
};
const imported = {
  sourceId: "1",
  grantId: "grant_synthetic",
  organizationId: "org_synthetic",
  membershipFields: { hasAccountOwnerRole: true, legacyRailsUserId: "7" },
  userId: owner.userId,
  email: owner.email,
  name: owner.name,
  userFields: { legacyRailsUserId: "7" },
};
function fixture(rows: unknown[], legacy: unknown[] = []) {
  return {
    execute: async (sql: string) => [sql.includes("FROM egghead_Subscription") ? rows : legacy, []],
  };
}
describe("CB-native renewal owner", () => {
  it("handles a new native buyer without a Rails user id or import map", async () => {
    expect(await renewalRecipient(fixture([owner]), "sub_synthetic", "cus_synthetic")).toEqual({
      userId: owner.userId,
      email: owner.email,
      firstName: "Owner Person",
      legacyUserId: null,
    });
  });
  it.each([
    { customerId: "cus_other" },
    { customerUserId: "other_owner" },
    { subscriptionFields: { ownerId: "other_owner" } },
    { subscriptionFields: { ownerId: owner.userId, membershipState: { ownerId: "other_owner" } } },
    { userId: null },
    { email: null },
    { userFields: { isBanned: true } },
    // Named merchant customer, but the byte-exact join found none (PR 194 r2, Sol B2).
    { customerRowId: null, customerId: null, customerUserId: null },
  ])("refuses a native identity mismatch %j", async (override) => {
    expect(
      await renewalRecipient(
        fixture([{ ...owner, ...override }]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).toBeNull();
  });
  it("allows absent merchant mapping but refuses duplicate native subscription rows", async () => {
    expect(
      await renewalRecipient(
        fixture([
          {
            ...owner,
            merchantCustomerId: null,
            customerRowId: null,
            customerId: null,
            customerUserId: null,
          },
        ]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).not.toBeNull();
    expect(
      await renewalRecipient(fixture([owner, owner]), "sub_synthetic", "cus_synthetic"),
    ).toBeNull();
  });
  it("both chains must agree; a present broken import must not fall back to native", async () => {
    expect(
      await renewalRecipient(fixture([owner], [imported]), "sub_synthetic", "cus_synthetic"),
    ).not.toBeNull();
    expect(
      await renewalRecipient(
        fixture([owner], [{ ...imported, userId: "other" }]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).toBeNull();
    expect(
      await renewalRecipient(
        fixture([owner], [{ ...imported, membershipFields: {} }]),
        "sub_synthetic",
        "cus_synthetic",
      ),
    ).toBeNull();
  });
});

const forbidden = async (): Promise<never> => {
  throw new Error("Must never write/send");
};

describe("IDs-only dry run and Rails parity", () => {
  const row = {
    subscriptionSuffix: "ynthetic",
    ownerUserId: "7",
    cbUserId: "owner",
    status: "would-send" as const,
  };
  it("compares suffix and owner, surfaces differences, and refuses collisions", () => {
    expect(compareRenewalParity([row], [row]).matches).toBe(true);
    expect(compareRenewalParity([row], [{ ...row, ownerUserId: "8" }]).matches).toBe(false);
    expect(compareRenewalParity([row, row], [row]).collision).toBe(true);
    expect(compareRenewalParity([row, { ...row, ownerUserId: "8" }], [row]).collision).toBe(true);
    expect(compareRenewalParity([{ ...row, ownerUserId: null }], [row]).eligibilityMatches).toBe(
      true,
    );
    expect(compareRenewalParity([row], []).onlyStripe).toHaveLength(1);
  });
  it("never calls claim, delivery or journal while probing ownership/suppression", async () => {
    const deps: RenewalDeps = {
      enabled: () => false,
      subscriptions: async () => [
        {
          id: "sub_synthetic",
          customer: "cus_synthetic",
          created: 100,
          status: "active",
          cancel_at_period_end: false,
          current_period_end: Date.parse("2026-03-08T06:00:00Z") / 1000,
          metadata: {},
          items: {
            data: [
              {
                price: {
                  id: "synthetic_price",
                  recurring: { interval: "year", interval_count: 1 },
                },
              },
            ],
          },
        },
      ],
      catalogue: { products: [], prices: ["synthetic_price"] },
      retrieveCustomer: forbidden,
      retrieveSubscription: forbidden,
      recipient: async () => ({
        userId: "owner",
        legacyUserId: "7",
        firstName: null,
        email: owner.email,
      }),
      journal: {
        state: forbidden,
        nearby: forbidden,
        claim: forbidden,
        complete: forbidden,
        unresolved: forbidden,
      },
      confirmBlockListReadable: forbidden,
      send: forbidden,
      log: () => {},
    };
    const rows = await dryRunRenewals(deps, "2026-02-21", async () => true);
    expect(rows).toEqual([{ ...row, status: "erased" }]);
    expect(JSON.stringify(rows)).not.toContain(owner.email);
    // Rails lists a plan with a failed payment too. It stays in the list, so the two
    // still match, and the line says that we don't write to it.
    const [active] = await deps.subscriptions("2026-02-21");
    const failed = Object.assign({}, active, { id: "sub_payment_failed", status: "past_due" });
    const both = { ...deps, subscriptions: async () => [failed, active] };
    const listed = await dryRunRenewals(both, "2026-02-21", async () => false);
    expect(listed.map((entry) => [entry.subscriptionSuffix, entry.status])).toEqual([
      [row.subscriptionSuffix, "would-send"],
      ["t_failed", "payment-failed"],
    ]);
    expect(compareRenewalParity(listed, listed)).toMatchObject({ matches: true });
    expect(await dryRunRenewals(both, "2026-02-21", async () => true)).toMatchObject([
      { status: "erased" },
      { status: "erased" },
    ]);
    deps.recipient = async () => {
      throw new Error("sensitive SQL failure");
    };
    expect(await dryRunRenewals(deps, "2026-02-21", async () => false)).toEqual([
      { ...row, cbUserId: null, ownerUserId: null, status: "owner-unavailable" },
    ]);
  });
});
