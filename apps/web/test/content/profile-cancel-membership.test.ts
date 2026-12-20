import { afterEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({ user: vi.fn(), portal: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error("redirect:" + url);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: deps.user }));
vi.mock("../../src/server/auth", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("../../src/subscriptions/billing", () => ({
  getMembershipBillingPortalUrl: deps.portal,
}));

import { cancelMembership, manageMembership } from "../../src/app/profile/actions";

afterEach(() => vi.clearAllMocks());

it("sends Cancel Membership to Stripe's cancel flow and Manage to the regular portal", async () => {
  deps.user.mockResolvedValue({ id: "synthetic" });
  deps.portal.mockResolvedValue("https://billing.stripe.com/p/session/synthetic");
  await expect(cancelMembership()).rejects.toThrow(
    "redirect:https://billing.stripe.com/p/session/synthetic",
  );
  expect(deps.portal).toHaveBeenLastCalledWith("synthetic", "cancel");
  await expect(manageMembership()).rejects.toThrow("redirect:https://billing.stripe.com/");
  expect(deps.portal).toHaveBeenLastCalledWith("synthetic");
});

it("falls back to the profile notice or sign-in", async () => {
  deps.user.mockResolvedValue({ id: "synthetic" });
  deps.portal.mockResolvedValue(null);
  await expect(cancelMembership()).rejects.toThrow("redirect:/profile?billing=unavailable");
  deps.user.mockResolvedValue(null);
  await expect(cancelMembership()).rejects.toThrow("redirect:/login?callbackUrl=%2Fprofile");
});
