import { describe, expect, it } from "vitest";
import { pastDueNotice } from "../../src/subscriptions/past-due-notice";

const pastDue = { pastDue: true, cancelAtPeriodEnd: false };

describe("past-due notice", () => {
  it("says canceling ends an individual membership right away", () => {
    expect(pastDueNotice({ ...pastDue, team: false })).toBe(
      "Your last payment didn’t go through. To pay, choose Manage Membership and open the plan. If you see Confirm payment, choose that. If not, choose Update payment method. Or cancel below. Canceling ends this membership right away.",
    );
  });

  it("says canceling ends a team membership right away, for everyone on it", () => {
    expect(pastDueNotice({ ...pastDue, team: true })).toBe(
      "Your last payment didn’t go through. To pay, choose Manage Membership and open the plan. If you see Confirm payment, choose that. If not, choose Update payment method. Or cancel below. Canceling ends the team membership right away, for everyone on it.",
    );
  });

  it.each([
    ["a plan that isn't past due", { pastDue: false, cancelAtPeriodEnd: false }],
    ["a plan that is ending and not past due", { pastDue: false, cancelAtPeriodEnd: true }],
  ])("shows nothing for %s", (_, billing) => {
    expect(pastDueNotice({ ...billing, team: false })).toBeNull();
    expect(pastDueNotice({ ...billing, team: true })).toBeNull();
  });

  it("says Stripe may still charge a plan set to end, and gives no date", () => {
    const text =
      "Your membership is set to end. Your last payment didn’t go through, and Stripe may still try your card again. If you don’t want to pay it, email support@egghead.io and we’ll end your membership.";
    const ending = { pastDue: true, cancelAtPeriodEnd: true };
    expect(pastDueNotice({ ...ending, team: false })).toBe(text);
    expect(pastDueNotice({ ...ending, team: true })).toBe(text);
  });

  it("names the step to pay and leaves canceling to Support with several plans", () => {
    expect(pastDueNotice({ ...pastDue, team: false, supportCancels: true })).toBe(
      "You have more than one plan, and at least one payment didn’t go through. To pay, choose Manage Membership and open the plan. If you see Confirm payment, choose that. If not, choose Update payment method. To cancel, email support@egghead.io.",
    );
  });

  it("shows nothing with no billing (a teammate, free mode or an unreadable plan)", () => {
    expect(pastDueNotice(null)).toBeNull();
  });
});
