// PR 183 (Macroscope): an over-capacity team's owner is told the team still has
// access only while the lifecycle's paid-through rule grants it. A lapsed team
// (unpaid, paused, past due beyond its paid-through date) gets neutral wording.
// The flags come from real lifecycle states, not hand-set booleans.
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { SubscriptionState } from "../../src/subscriptions/lifecycle";
import { overCapacityFlags } from "../../src/subscriptions/over-capacity-copy";
import type { OwnedTeamSubscription } from "../../src/subscriptions/team";

const mocks = vi.hoisted(() => ({
  team: vi.fn(),
  execute: vi.fn(),
  refresh: vi.fn(),
  portal: vi.fn(),
}));
vi.mock("../../src/db/local-docker", async (original) => ({
  ...(await original<typeof import("../../src/db/local-docker")>()),
  getEggheadMysqlPool: () => ({ execute: mocks.execute }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ origin: "https://egghead-web.vercel.app" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error("redirect:" + path);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "owner", email: "owner@example.test" }),
  getCurrentUserFromRequest: async () => ({ user: { id: "owner" } }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => true,
  isGithubAuthConfigured: () => false,
}));
vi.mock("../../src/server/auth", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInEmailAction: vi.fn() }));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead-web.vercel.app",
}));
vi.mock("../../src/subscriptions/configuration", () => ({
  subscriptionCheckoutReady: () => true,
}));
vi.mock("../../src/subscriptions/request-checkout", () => ({
  subscriptionCheckoutAtRequest: () => true,
}));
vi.mock("../../src/subscriptions/checkout", () => ({ createMembershipCheckout: vi.fn() }));
vi.mock("../../src/subscriptions/production", () => ({ productionWriterRequested: () => false }));
vi.mock("../../src/subscriptions/write-policy", () => ({
  membershipWritesAllowed: () => true,
  teamWritesAllowed: () => true,
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: async () => ({ id: "team-subscription" }),
}));
vi.mock("../../src/access/evaluate", () => ({
  evaluateContentAccessForUser: async () => ({ granted: false, entitlementTypes: [] }),
}));
vi.mock("../../src/subscriptions/team", () => ({ getOwnedTeamSubscription: mocks.team }));
vi.mock("../../src/subscriptions/team-invite-token", () => ({
  createTeamInviteToken: () => "synthetic-token",
}));
vi.mock("../../src/subscriptions/billing", () => ({
  membershipIntervalLabel: (interval: string) => interval,
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: async () => [],
  membershipPrices: () => [],
}));
vi.mock("../../src/subscriptions/team-portal", () => ({
  refreshTeamBilling: mocks.refresh,
  teamPortal: mocks.portal,
}));
vi.mock("../../src/app/team/actions", () => ({
  manageTeamSubscription: vi.fn(),
  claimTeamSeat: vi.fn(),
  inviteTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
  prepareTeamSeatReduction: vi.fn(),
}));
import PricingPage from "../../src/app/pricing/page";
import TeamPage from "../../src/app/team/page";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const FUTURE = Math.floor(NOW / 1000) + 30 * 24 * 3600;
const PAST = Math.floor(NOW / 1000) - 24 * 3600;
const ASSURANCE = "still has access";

function state(status: SubscriptionState["status"], currentPeriodEnd: number): SubscriptionState {
  return {
    ownerId: "owner",
    kind: "team",
    seats: 2,
    status,
    currentPeriodEnd,
    revision: null,
    reduction: null,
    assignments: ["owner", "a", "b"].map((userId) => ({ userId, assignedAt: 1 })),
  };
}

function team(input: SubscriptionState): OwnedTeamSubscription {
  return {
    ...overCapacityFlags(input, NOW),
    availableSeats: 0,
    id: "team-subscription",
    members: ["owner", "a", "b"].map((userId) => ({
      email: `${userId}@example.test`,
      entitlementId: `ent-${userId}`,
      isOwner: userId === "owner",
      joinedAt: new Date(NOW),
      name: null,
      userId,
    })),
    ownerHasSeat: true,
    ownerId: "owner",
    productName: "Team",
    stripeSubscriptionId: "sub_synthetic",
    totalSeats: 2,
    usedSeats: 3,
  };
}

async function html(element: React.ReactElement) {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}
const pages = {
  team: () => html(<TeamPage searchParams={Promise.resolve({})} />),
  pricing: () => html(<PricingPage searchParams={Promise.resolve({})} />),
};

beforeEach(() => {
  mocks.team.mockReset();
  mocks.execute.mockReset();
});

it.each(Object.entries(pages))(
  "%s: an over-capacity team that is paid through is told it still has access",
  async (_name, render) => {
    mocks.team.mockResolvedValue(team(state("active", FUTURE)));
    const body = await render();
    expect(body).toContain("more members than paid seats");
    expect(body).toContain(ASSURANCE);
  },
);

it.each(
  Object.entries(pages).flatMap(([name, render]) =>
    (
      [
        ["unpaid", state("unpaid", FUTURE)],
        ["past due beyond its paid-through date", state("past_due", PAST)],
        ["paused", state("paused", FUTURE)],
      ] as const
    ).map(([label, input]) => [name, label, input, render] as const),
  ),
)(
  "%s: an over-capacity team that is %s is never promised access",
  async (_name, _label, input, render) => {
    const owned = team(input);
    expect(owned).toMatchObject({ capacityReviewRequired: true, capacityAccessKept: false });
    mocks.team.mockResolvedValue(owned);
    const body = await render();
    expect(body).toContain("Choose who keeps a seat");
    expect(body).not.toContain(ASSURANCE);
  },
);

const learningPage = () => html(<TeamPage searchParams={Promise.resolve({ view: "learning" })} />);

it("keeps capacity review visible and loads learning only on its owner view", async () => {
  const owned = team(state("active", FUTURE));
  for (const member of owned.members) member.joinedAt = new Date(0);
  mocks.team.mockResolvedValue({
    ...owned,
    learningEnabled: true,
  });
  const roster = await pages.team();
  expect(roster).toContain("/team?view=learning");
  expect(roster).toContain("Your roster");
  expect(roster).toContain('id="seat-reduction"');
  expect(mocks.execute).not.toHaveBeenCalled();
  mocks.execute.mockResolvedValue([
    [{ userId: "a", completedMs: Date.now() - 86400000, topic: "TypeScript" }],
  ]);
  const body = await learningPage();
  expect(body).toContain("Review seats");
  expect(body).toContain("TypeScript");
  expect(body).not.toContain("a@example.test");
  expect(body).not.toContain("synthetic-token");
  expect(mocks.execute).toHaveBeenCalledTimes(1);
});

it("does not query progress for an inactive subscription even with a learning URL", async () => {
  mocks.team.mockResolvedValue({ ...team(state("unpaid", PAST)), learningEnabled: false });
  expect(await learningPage()).toContain("Your roster");
  expect(mocks.execute).not.toHaveBeenCalled();
});

it("distinguishes a failed read from no activity", async () => {
  mocks.team.mockResolvedValue({ ...team(state("active", FUTURE)), learningEnabled: true });
  mocks.execute.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([[]]);
  expect(await learningPage()).toContain("Learning activity is unavailable");
  expect(await learningPage()).toContain("No completed lessons yet");
});

it("shows invitations without an advance selection for six assigned and eight paid", async () => {
  const owned = team(state("active", FUTURE));
  mocks.team.mockResolvedValue({
    ...owned,
    usedSeats: 6,
    totalSeats: 8,
    availableSeats: 2,
    capacityReviewRequired: false,
    capacityAccessKept: false,
  });
  const body = await pages.team();
  expect(body).toContain("Invite teammates");
  expect(body).not.toMatch(
    /New seat count|Confirm team access|before reducing|support@egghead|Manage subscription/,
  );
});
it("shows a fixed paid count and protects the assigned owner", async () => {
  mocks.team.mockResolvedValue({ ...team(state("active", FUTURE)), version: "current" });
  const body = await pages.team();
  expect(body).toContain("Confirm team access");
  expect(body).toContain("you, required");
  expect(body.replaceAll("<!-- -->", "")).toContain("1 of 2 seats selected");
  expect(body).not.toMatch(/name="seats"|New seat count|Save retained/);
});

it("rereads the verified roster on return and offers a retry when Stripe is unavailable", async () => {
  const after = { ...team(state("active", FUTURE)), signedTestTeam: true, version: "current" };
  const before = {
    ...after,
    totalSeats: 4,
    availableSeats: 1,
    capacityReviewRequired: false,
    capacityAccessKept: false,
  };
  mocks.team.mockResolvedValueOnce(before).mockResolvedValue(after);
  mocks.refresh.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  mocks.portal.mockResolvedValue(true);
  const returned = () => html(<TeamPage searchParams={Promise.resolve({ billing: "return" })} />);
  const body = await returned();
  expect(mocks.refresh).toHaveBeenCalledWith(before);
  expect(body).toContain("Confirm team access");
  expect(body).toContain("Manage subscription");
  expect(body).not.toContain("Remove</button>");
  expect(await returned()).toContain("Try again");
});
