import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { MembershipBillingSummary } from "../../src/subscriptions/billing";
import type { PrivateAccountProfile } from "../../src/profile/data";
import type { OwnedTeamSubscription, TeamMembershipAccess } from "../../src/subscriptions/team";

const deps = vi.hoisted(() => ({
  billing: vi.fn<() => Promise<MembershipBillingSummary | null>>(),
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
vi.mock("../../src/subscriptions/billing", () => ({ getMembershipBillingSummary: deps.billing }));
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
const TEAM = "Canceling ends the team membership right away, for everyone on it.";

function profile(libraryWide: boolean): PrivateAccountProfile {
  return {
    id: "owner",
    name: "Synthetic Owner",
    email: "owner@example.test",
    memberSince: null,
    publicProfilePath: "/u/owner",
    githubConnection: { connected: false, disconnectAllowed: false, blockedReason: null },
    learningAccess: { libraryWide, courseSpecific: [], legacyProQuarantined: false },
    learning: { lessonCount: 0, courseCount: 0, recentlyCompleted: [] },
  };
}
const billing = (team: boolean): MembershipBillingSummary => ({
  billingInterval: "Yearly",
  cost: "$300",
  renewsAt: new Date("2027-01-01T00:00:00Z"),
  cancelAtPeriodEnd: false,
  pastDue: true,
  team,
  invoicePdfUrl: null,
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

it("a past-due member who has lost library access still gets the buttons the notice names", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue(billing(false));
  const html = await render();
  expect(html).toContain(INDIVIDUAL);
  expect(html).toContain("Manage Membership");
  expect(html).toContain("Cancel Membership");
});

it("a member without library access and a plan in good standing gets no billing buttons", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue({ ...billing(false), pastDue: false });
  const html = await render();
  expect(html).not.toContain("Manage Membership");
  expect(html).not.toContain("Cancel Membership");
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
