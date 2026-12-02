import { describe, expect, it, vi } from "vitest";
import { readPayerEvidence } from "../grants/payer-evidence";

const grant = {
  userId: "user_synthetic",
  organizationId: "org_synthetic",
  organizationMembershipId: "member_synthetic",
  metadata: { railsUserId: "17", railsAccountId: "23" },
};
const member = {
  id: "member_synthetic",
  userId: "user_synthetic",
  organizationId: "org_synthetic",
  fields: { legacyRailsUserId: "17", legacyRailsAccountId: "23", hasAccountOwnerRole: true },
};

describe("scoped imported payer evidence", () => {
  it.each([true, false])(
    "uses the imported scoped owner boolean, not quantity or last member (%s)",
    async (hasAccountOwnerRole) => {
      expect(
        await readPayerEvidence(grant, async () => ({
          ...member,
          fields: { ...member.fields, hasAccountOwnerRole },
        })),
      ).toBe(hasAccountOwnerRole ? "owner" : "not-owner");
    },
  );
  it("accepts safe numeric Rails ids without silently treating them as missing owner proof", async () => {
    expect(
      await readPayerEvidence(
        { ...grant, metadata: { railsUserId: 17, railsAccountId: 23 } },
        async () => ({
          ...member,
          fields: { ...member.fields, legacyRailsUserId: 17, legacyRailsAccountId: 23 },
        }),
      ),
    ).toBe("owner");
    expect(
      await readPayerEvidence(
        { ...grant, metadata: { railsUserId: 17, railsAccountId: 23 } },
        async () => ({ ...member, fields: { ...member.fields, hasAccountOwnerRole: false } }),
      ),
    ).toBe("not-owner");
  });
  it("missing evidence preserves old payer behavior without an unrelated membership read", async () => {
    const lookup = vi.fn(async () => member);
    expect(await readPayerEvidence({ ...grant, metadata: {} }, lookup)).toBe("unknown");
    expect(lookup).not.toHaveBeenCalled();
  });
  it("never borrows owner/member evidence across user, organization or Rails scope", async () => {
    await Promise.all(
      [
        { ...member, userId: "user_other_synthetic" },
        { ...member, organizationId: "org_other_synthetic" },
        { ...member, id: "member_other_synthetic" },
        { ...member, fields: { ...member.fields, legacyRailsUserId: "99" } },
        { ...member, fields: { ...member.fields, legacyRailsAccountId: "99" } },
        { ...member, fields: { ...member.fields, hasAccountOwnerRole: "false" } },
        { ...member, fields: {} },
        undefined,
      ].map(async (value) =>
        expect(await readPayerEvidence(grant, async () => value)).toBe("unknown"),
      ),
    );
  });
  it("IO failure is retryable, not missing-proof permission to extend", async () => {
    await expect(
      readPayerEvidence(grant, async () => {
        throw new Error("synthetic IO failure");
      }),
    ).rejects.toThrow();
  });
});
