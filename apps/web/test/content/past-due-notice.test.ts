import { describe, expect, it } from "vitest";
import { pastDueNotice } from "../../src/subscriptions/past-due-notice";

const pastDue = { pastDue: true, cancelAtPeriodEnd: false };

describe("past-due notice", () => {
  it("says canceling ends an individual membership right away", () => {
    expect(pastDueNotice({ ...pastDue, team: false })).toBe(
      "Your last payment did not go through. Update your card under Manage Membership, or cancel below. Canceling ends this membership right away.",
    );
  });

  it("says canceling ends a team membership right away, for everyone on it", () => {
    expect(pastDueNotice({ ...pastDue, team: true })).toBe(
      "Your last payment did not go through. Update your card under Manage Membership, or cancel below. Canceling ends the team membership right away, for everyone on it.",
    );
  });

  it.each([
    ["a plan that isn't past due", { pastDue: false, cancelAtPeriodEnd: false }],
    ["a past-due plan with a cancel already scheduled", { pastDue: true, cancelAtPeriodEnd: true }],
    ["a plan that is ending and not past due", { pastDue: false, cancelAtPeriodEnd: true }],
  ])("shows nothing for %s", (_, billing) => {
    expect(pastDueNotice({ ...billing, team: false })).toBeNull();
    expect(pastDueNotice({ ...billing, team: true })).toBeNull();
  });

  it("shows nothing with no billing (a teammate, free mode or an unreadable plan)", () => {
    expect(pastDueNotice(null)).toBeNull();
  });
});
