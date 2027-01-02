import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { MemberBilling } from "../../src/subscriptions/billing";
import type { PrivateAccountProfile } from "../../src/profile/data";
import type { OwnedTeamSubscription, TeamMembershipAccess } from "../../src/subscriptions/team";
import { TEAM_OWNER_SEES_SINCE_JOINING } from "../../src/subscriptions/team-owner-sees";

const deps = vi.hoisted(() => ({
  billing: vi.fn<() => Promise<MemberBilling | "unavailable" | null>>(),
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
// Someone who pays is never told they have no plan.
const NO_PLAN = /Subscribe|No active membership|Unlock the full library/;
const UNAVAILABLE = "We couldn’t load your billing.";
// For a payer whose own account has no library access.
const PAYS_WITHOUT_ACCESS =
  /You manage this plan, but your own account doesn’t have library access\. If you need it, email <a[^>]*href="mailto:support@egghead\.io"/;
const words = (html: string) => html.replaceAll(/\s+/g, " ");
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
  id: "team_row",
  inviteKey: null,
  members: [],
  ownerHasSeat: true,
  ownerId: "owner",
  productName: "egghead Pro",
  stripeSubscriptionId: "sub_team",
  totalSeats: 3,
  usedSeats: 1,
};

async function rendered() {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(ProfilePage({ searchParams: Promise.resolve({}) }), {
    onError: (error) => {
      errors.push(error);
    },
  });
  const html = (await new Response(stream).text()).replaceAll("<!-- -->", "");
  return { errors, html };
}
async function render() {
  const { errors, html } = await rendered();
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
  // The date of the renewal after this one: true once they pay.
  expect(html).toMatch(/Renews<.*2027/);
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
  // Stripe's date is the end of the period nobody paid for, and it still tries the card.
  expect(html).toContain("Stripe may still try your card again.");
  expect(html).not.toMatch(/2027|will not renew/);
  // Paid, the same plan has its date again.
  deps.billing.mockResolvedValue({ ...billing(false), pastDue: false, cancelAtPeriodEnd: true });
  expect(await render()).toMatch(/2027.*will not renew/);
});

it("someone who pays for a plan without library access can see and manage it", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue({ ...billing(true), pastDue: false });
  const html = await render();
  expect(html).toContain("Yearly");
  expect(html).toContain("$300");
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(false);
  expect(html).toContain("Membership active");
  expect(words(html)).toMatch(PAYS_WITHOUT_ACCESS);
  expect(html).not.toMatch(NO_PLAN);
  // With access, or a payment problem, something else needs saying.
  deps.billing.mockResolvedValue(billing(true));
  expect(words(await render())).not.toMatch(PAYS_WITHOUT_ACCESS);
  deps.profile.mockResolvedValue(profile(true));
  deps.billing.mockResolvedValue({ ...billing(true), pastDue: false });
  expect(words(await render())).not.toMatch(PAYS_WITHOUT_ACCESS);
});

it("says nothing about access when it couldn't read it", async () => {
  deps.profile.mockRejectedValue(new Error("gone"));
  deps.billing.mockResolvedValue({ ...billing(true), pastDue: false });
  const { errors, html } = await rendered();
  // The whole box fails, and with it every sentence about the plan.
  expect(errors).toEqual([new Error("gone")]);
  expect(html).not.toContain("Synthetic Owner");
  expect(html).not.toContain("You manage this plan");
});

it.each([true, false])("a failed read sends someone to Support (library: %s)", async (library) => {
  deps.profile.mockResolvedValue(profile(library));
  deps.billing.mockResolvedValue("unavailable");
  const html = await render();
  expect(html).toContain(UNAVAILABLE);
  expect(words(html)).not.toMatch(PAYS_WITHOUT_ACCESS);
  expect(html).toContain("mailto:support@egghead.io");
  expect(html).not.toMatch(NO_PLAN);
  expect(button(html, "Manage Membership")).toBe(false);
  expect(html).not.toContain("will not renew");
});

it("no plan is still no plan", async () => {
  deps.profile.mockResolvedValue(profile(false));
  deps.billing.mockResolvedValue(null);
  const html = await render();
  expect(html).not.toContain(UNAVAILABLE);
  expect(subscribe(html)).toBe(true);
});

it("a plan that ended lends its dates to nobody's library access", async () => {
  deps.billing.mockResolvedValue({
    ...billing(false),
    pastDue: false,
    running: false,
    cancelAtPeriodEnd: true,
  });
  const html = await render();
  expect(html).not.toMatch(/Yearly|\$300|2027|will not renew/);
  // Its invoices are still there to open.
  expect(button(html, "Manage Membership")).toBe(true);
});

it("a past-due plan beside another leaves canceling to Support", async () => {
  deps.billing.mockResolvedValue({ ...billing(false), supportCancels: true });
  const html = await render();
  expect(html).toContain(
    "You have more than one plan, and at least one payment didn’t go through.",
  );
  expect(html).toContain("To cancel, email support@egghead.io.");
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(false);
});

it.each([
  ["running", "You also pay for an older egghead plan."],
  ["unknown", "You may also pay for an older egghead plan."],
] as const)(
  "beside a new-site plan, an old one that is %s goes to Support",
  async (oldPlan, text) => {
    deps.billing.mockResolvedValue({ ...billing(false), pastDue: false, oldPlan });
    const html = (await render()).replaceAll(/\s+/g, " ");
    expect(html).toContain(text);
    expect(button(html, "Manage Membership")).toBe(true);
  },
);

it("says when the amount is the next invoice's, not the plan's price", async () => {
  deps.billing.mockResolvedValue({ ...billing(false), pastDue: false });
  const plan = await render();
  expect(plan).toContain("Cost</dt>");
  deps.billing.mockResolvedValue({ ...billing(false), pastDue: false, costIsNextInvoice: true });
  const old = await render();
  expect(old).toContain("Next invoice</dt>");
  expect(old).not.toContain("Cost</dt>");
});

it("says no invoice is coming for an old plan set to end, and only then", async () => {
  const old = { ...billing(false), pastDue: false, cost: null, costIsNextInvoice: true };
  deps.billing.mockResolvedValue({ ...old, cancelAtPeriodEnd: true });
  expect(await render()).toContain(">None</dd>");
  // Stripe couldn't say.
  deps.billing.mockResolvedValue(old);
  expect(await render()).toContain(">Not available</dd>");
  // Stripe still tries the payment that failed.
  deps.billing.mockResolvedValue({ ...old, cancelAtPeriodEnd: true, pastDue: true });
  const failed = await render();
  expect(failed).toContain(">Not available</dd>");
  expect(failed).not.toContain(">None</dd>");
  deps.billing.mockResolvedValue({ ...old, costIsNextInvoice: false, cancelAtPeriodEnd: true });
  expect(await render()).toContain(">Not available</dd>");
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

const seat: TeamMembershipAccess = {
  ownerEmail: "boss@example.test",
  ownerId: "boss",
  ownerName: "Boss",
  productName: "egghead Pro",
  subscriptionId: "sub_boss",
};

it.each([
  ["no plan of their own", null],
  ["a plan of their own that ended", { ...billing(true), running: false }],
])("a teammate with %s sees no notice and no billing buttons", async (_, own) => {
  deps.seat.mockResolvedValue(seat);
  deps.billing.mockResolvedValue(own);
  const html = await render();
  expect(html).toContain("through a team account.");
  expect(html).not.toContain("Your last payment didn’t go through");
  expect(button(html, "Manage Membership")).toBe(false);
  expect(button(html, "Cancel Membership")).toBe(false);
  expect(html).not.toContain("Contact support to manage this access.");
  expect(html).not.toContain("plan of your own");
  expect(html).not.toContain("Yearly");
});

it("everybody with a seat reads what the owner can see, and the owner doesn't", async () => {
  const says = async () =>
    (await render()).replaceAll("&#x27;", "'").includes(TEAM_OWNER_SEES_SINCE_JOINING);
  deps.billing.mockResolvedValue(null);
  deps.seat.mockResolvedValue(seat);
  expect(await says()).toBe(true);
  deps.billing.mockResolvedValue(billing(false));
  expect(await says()).toBe(true);
  deps.seat.mockResolvedValue({ ...seat, ownerId: "owner" });
  expect(await says()).toBe(false);
  deps.seat.mockResolvedValue(null);
  expect(await says()).toBe(false);
});

it("a teammate who also pays for a plan of their own can manage and cancel it", async () => {
  deps.seat.mockResolvedValue(seat);
  deps.billing.mockResolvedValue(billing(false));
  const html = await render();
  expect(html).toContain("Boss");
  expect(html).toContain("You also pay for a plan of your own.");
  expect(html).toContain("Yearly");
  expect(html).toContain(INDIVIDUAL);
  expect(button(html, "Manage Membership")).toBe(true);
  expect(button(html, "Cancel Membership")).toBe(true);
});

it("a teammate whose own plan can't be read is sent to Support", async () => {
  deps.seat.mockResolvedValue(seat);
  deps.billing.mockResolvedValue("unavailable");
  const html = await render();
  expect(html).toContain(UNAVAILABLE);
  expect(html).toContain("through a team account.");
});
