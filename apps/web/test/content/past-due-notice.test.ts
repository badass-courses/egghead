import { describe, expect, it } from "vitest";
import { pastDueNotice } from "../../src/subscriptions/past-due-notice";

const pastDue = { pastDue: true, cancelAtPeriodEnd: false };

describe("past-due notice", () => {
  it("tells an individual that canceling ends their access right away", () => {
    expect(pastDueNotice(pastDue, false)).toBe(
      "Your last payment did not go through. Update your card under Manage Membership, or cancel below. Canceling ends your access right away.",
    );
  });

  it("tells a team owner that canceling ends access for the whole team", () => {
    expect(pastDueNotice(pastDue, true)).toBe(
      "Your last payment did not go through. Update your card under Manage Membership, or cancel below. Canceling ends access right away for you and your whole team.",
    );
  });

  it.each([
    ["a plan that isn't past due", { pastDue: false, cancelAtPeriodEnd: false }],
    ["a past-due plan with a cancel already scheduled", { pastDue: true, cancelAtPeriodEnd: true }],
    ["a plan that is ending and not past due", { pastDue: false, cancelAtPeriodEnd: true }],
    ["no billing (a teammate, free mode or an unreadable plan)", null],
  ])("shows nothing for %s", (_, billing) => {
    expect(pastDueNotice(billing, false)).toBeNull();
    expect(pastDueNotice(billing, true)).toBeNull();
  });
});
