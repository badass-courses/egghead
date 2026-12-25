import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { MemberBilling } from "../../src/subscriptions/billing";
import type { PrivateAccountProfile } from "../../src/profile/data";
import type { OwnedTeamSubscription, TeamMembershipAccess } from "../../src/subscriptions/team";

const deps = vi.hoisted(() => ({
  billing: vi.fn<() => Promise<MemberBilling | null>>(),
  profile: vi.fn<() => Promise<PrivateAccountProfile | null>>(),
  owned: vi.fn<() => Promise<OwnedTeamSubscription | null>>(),
  seat: vi.fn<() => Promise<TeamMembershipAccess | null>>(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// The GitHub control calls useRouter; nothing here navigates.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("notFound");
  },
  redirect: () => {
    throw new Error("redirect");
  },
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "owner", role: "user" }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => false,
  isGithubConnectAvailable: () => false,
}));
vi.mock("../../src/profile/data", () => ({ getPrivateAccountProfile: deps.profile }));
vi.mock("../../src/subscriptions/billing", () => ({ getMemberBilling: deps.billing }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: deps.seat,
  getOwnedTeamSubscription: deps.owned,
}));
vi.mock("../../src/app/profile/actions", () => ({
  cancelMembership: vi.fn(),
  connectGithubAccount: vi.fn(),
  disconnectGithubAccount: vi.fn(),
  manageMembership: vi.fn(),
  signOutOfEgghead: vi.fn(),
  updateProfileName: vi.fn(),
}));

import ProfilePage from "../../src/app/profile/page";

const INDIVIDUAL = "Canceling ends this membership right away.";
const PAYMENT_PROBLEM = "Your membership has a payment problem.";
// The button element itself: the notice also says "under Manage Membership".
const button = (html: string, label: string) =>
  new RegExp(`<button[^>]*>${label}</button>`).test(html);
// The pricing link someone without a plan sees.
const subscribe = (html: string) => />Subscribe</.test(html);
const TEAM = "Canceling ends the team membership right away, for everyone on it.";

function profile(libraryWide: boolean): PrivateAccountProfile {
  return {
    id: "owner",
    name: "Synthetic Owner",
    email: "owner@example.test",
    memberSince: null,
    publicProfilePath: "/u/owner",
    githubConnection: { connected: false, disconnectAllowed: false, blockedReason: null },
    memberGithub: "not-connected",
    emailSignInAvailable: false,
    learningAccess: { libraryWide, courseSpecific: [], legacyProQuarantined: false },
    learning: { lessonCount: 0, courseCount: 0, recentlyCompleted: [] },
  };
}
const billing = (team: boolean): MemberBilling => ({
  billingInterval: "Yearly",
  cost: "$300",
  renewsAt: new Date("2027-01-01T00:00:00Z"),
  cancelAtPeriodEnd: false,
  running: true,
  pastDue: true,
  team,
});
const ownedTeam: OwnedTeamSubscription = {
  availableSeats: 2,
  capacityReviewRequired: false,
  capacityAccessKept: false,
  reductionSeats: null,
  id: "team_row",
  members: [],
  ownerHasSeat: true,
  ownerId: "owner",
  productName: "egghead Pro",
  stripeSubscriptionId: "sub_team",
  totalSeats: 3,
  usedSeats: 1,
};

async function render() {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(ProfilePage({ searchParams: Promise.resolve({}) }), {
    onError: (error) => {
      errors.push(error);
    },
  });
  const html = (await new Response(stream).text()).replaceAll("<!-- -->", "");
  // A render that fell back to the loading state proves nothing.
  expect(errors).toEqual([]);
  expect(html).toContain("Synthetic Owner");
  return html;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("EGGHEAD_FREE_MODE", "0");
  // The subscribe link someone without library access sees.
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.example.test");
  vi.stubGlobal("React", React);
  deps.profile.mockResolvedValue(profile(true));
  deps.owned.mockResolvedValue(null);
  deps.seat.mockResolvedValue(null);
});

it("an individual plan past due beside a team the person owns reads the individual sentence", async () => {
  deps.billing.mockResolvedValue(billing(false));
  deps.owned.mockResolvedValue(ownedTeam);
  const html = await render();
  expect(html).toContain(INDIVIDUAL);
  expect(html).not.toContain(TEAM);
});

it("a team plan past due, with no other team owned, reads the team sentence", async () => {
  deps.billing.mockResolvedValue(billing(true));
  const html = await render();
  expect(html).toContain(TEAM);
  expect(html).not.toContain(INDIVIDUAL);
});

it("a past-due member who has lost library access gets the buttons the notice names, and no subscribe", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue(billing(false));
  const html = await render();
  expect(html).toContain(INDIVIDUAL);
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(true);
  expect(html).toContain(PAYMENT_PROBLEM);
  expect(html).not.toContain("Subscribe for full library access.");
  expect(subscribe(html)).toBe(false);
});

it("a past-due member without access whose cancel is already scheduled can manage but not cancel", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue({ ...billing(false), cancelAtPeriodEnd: true });
  const html = await render();
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(false);
  expect(html).not.toContain(INDIVIDUAL);
  expect(html).toContain(PAYMENT_PROBLEM);
  expect(subscribe(html)).toBe(false);
});

it("someone who pays for a plan without library access can see and manage it", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue({ ...billing(true), pastDue: false });
  const html = await render();
  expect(html).toContain("Yearly");
  expect(html).toContain("$300");
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(false);
  expect(html).not.toContain("Subscribe for full library access.");
  expect(subscribe(html)).toBe(false);
});

it("several plans on one customer show the buttons without a single price or date", async () => {
  deps.billing.mockResolvedValue({
    ...billing(false),
    billingInterval: null,
    cost: null,
    renewsAt: null,
    pastDue: false,
  });
  const html = await render();
  expect(button(html, "Manage Membership")).toBe(true);
  expect(html.match(/Billing details unavailable/g)).toHaveLength(2);
  expect(html).toContain("Not available");
});

it("a member whose plan has ended gets no billing buttons", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue({ ...billing(false), pastDue: false, running: false });
  const html = await render();
  expect(button(html, "Manage Membership")).toBe(false);
  expect(button(html, "Cancel Membership")).toBe(false);
  expect(html).not.toContain(PAYMENT_PROBLEM);
  expect(html).toContain("Subscribe for full library access.");
  expect(subscribe(html)).toBe(true);
});

it("a teammate sees no notice and no billing buttons", async () => {
  deps.seat.mockResolvedValue({
    ownerEmail: "boss@example.test",
    ownerId: "boss",
    ownerName: "Boss",
    productName: "egghead Pro",
    subscriptionId: "sub_boss",
  });
  deps.billing.mockResolvedValue(billing(true));
  const html = await render();
  expect(html).not.toContain("Your last payment did not go through.");
  expect(html).not.toContain("Cancel Membership");
  expect(html).not.toContain("Contact support to manage this access.");
  // A teammate's billing is never read.
  expect(deps.billing).not.toHaveBeenCalled();
});
