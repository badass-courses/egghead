import { describe, expect, it } from "vitest";
import { MEMBERSHIP_ORIGIN } from "@egghead/core/membership-offer";
import { safeCallbackPath } from "../../src/server/auth-callback-path";
import { signInLinkNext } from "../../src/signup/signin-link";
import { teamCheckoutEnabled } from "../../src/subscriptions/builder-payments";
import { membershipLogin } from "../../src/subscriptions/individual-pricing";
import { teamPricing, teamSignIn } from "../../src/subscriptions/team-pricing";
import { allowedMembershipStatement } from "../../src/subscriptions/writer-statements";

it("requires explicit sales and writer configuration to offer a team checkout", () => {
  expect(teamCheckoutEnabled({})).toBe(false);
  expect(teamCheckoutEnabled({ EGGHEAD_TEAM_CHECKOUT_ENABLED: "1" })).toBe(false);
});

describe("team sign-in returns to the reviewed local selection", () => {
  for (const interval of ["monthly", "quarterly", "annual"] as const) {
    it.each([2, 5, 100])(interval + " for %i seats", (quantity) => {
      const choice = { interval, quantity };
      const login = new URL(teamSignIn(choice), MEMBERSHIP_ORIGIN);
      expect(login.origin).toBe(MEMBERSHIP_ORIGIN);
      expect(login.pathname).toBe("/login");
      const resume = safeCallbackPath(login.searchParams.get("callbackUrl"));
      expect(resume).toBe(teamPricing(choice) + "&resume=1");
      expect(membershipLogin(resume)).toEqual({ signup: null });
      expect(signInLinkNext(resume)).toBe(resume);
      expect(new URL(resume, MEMBERSHIP_ORIGIN).origin).toBe(MEMBERSHIP_ORIGIN);
    });
  }
});

it("permits only the six-field recovery insert on the membership writer", () => {
  const table = "`egghead_PaymentResolution`";
  expect(
    allowedMembershipStatement(
      "insert into " +
        table +
        " (`id`, `attemptId`, `outcome`, `reviewer`, `reason`, `resolvedAt`) values (?, ?, ?, ?, ?, ?)",
    ),
  ).toBe(true);
  for (const statement of [
    "select * from " + table,
    "delete from " + table + " where `attemptId` = ?",
    "update " + table + " set `outcome` = ? where `id` = ?",
  ])
    expect(allowedMembershipStatement(statement)).toBe(false);
});
