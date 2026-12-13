import { expect, it, vi } from "vitest";
const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/access/evaluate", async (original) => ({
  ...(await original<typeof import("../../src/access/evaluate")>()),
  readAccessEntitlementsForUser: read,
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: vi.fn(),
  getCourseBuilderAdapter: vi.fn(),
}));
import { hasLibraryAccess, hasImportedSubscriptionAccess } from "../../src/subscriptions/status";
it.each([
  ["egghead_lifetime_access", "rails_role", true, false],
  ["egghead_staff_special_access", "rails_role", true, false],
  ["egghead_basic_legacy_access", "rails_role", true, false],
  ["egghead_membership_access", "rails_role", true, false],
  ["egghead_all_access_subscription", "rails_legacy_subscription", true, false],
  ["egghead_all_access_subscription", "rails_account_subscription", true, true],
  ["egghead_all_access_subscription", "stripe_subscription", true, false],
  ["egghead_legacy_pro_quarantine", "rails_role", false, false],
  ["egghead_playlist_access", "rails_purchase", false, false],
] as const)(
  "checks %s from %s before offering a seat and keeps payment replays independent",
  async (entitlementType, sourceType, covered, imported) => {
    read.mockResolvedValue([
      { entitlementType, sourceType, sellableType: "Playlist", sellableId: "4" },
    ]);
    expect(await hasLibraryAccess("tester")).toBe(covered);
    expect(await hasImportedSubscriptionAccess("tester")).toBe(imported);
  },
);
