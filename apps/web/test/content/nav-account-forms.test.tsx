// Which forms tell the header that the account changed: every one that signs somebody out,
// or changes the name or the access it shows, in the same document.
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { PrivateAccountProfile } from "../../src/profile/data";
import type { OwnedTeamSubscription } from "../../src/subscriptions/team";

const EMAIL = "member@example.test";
vi.mock("../../src/app/nav-account-follows", () => ({
  NavAccountFollows: ({ signsOut = false }: { signsOut?: boolean }) => (
    <i data-follows={signsOut ? "signed-out" : "changed"} />
  ),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("notFound");
  },
  redirect: (path: string) => {
    throw new Error("redirect:" + path);
  },
}));
vi.mock("../../src/server/auth", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInEmailAction: vi.fn() }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "owner", role: "user", email: EMAIL }),
  getCurrentUserFromRequest: async () => ({ user: { id: "owner", access: { granted: false } } }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => false,
  isGithubAuthConfigured: () => false,
  isGithubConnectAvailable: () => false,
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead.example.test",
}));
vi.mock("../../src/subscriptions/write-policy", async (original) => ({
  ...(await original<object>()),
  membershipWritesAllowed: () => true,
  teamWritesAllowed: () => true,
}));
const deps = vi.hoisted(() => ({
  profile: vi.fn<() => Promise<PrivateAccountProfile | null>>(),
  owned: vi.fn<() => Promise<OwnedTeamSubscription | null>>(),
}));
vi.mock("../../src/profile/data", () => ({ getPrivateAccountProfile: deps.profile }));
vi.mock("../../src/subscriptions/billing", () => ({ getMemberBilling: async () => null }));
vi.mock("../../src/subscriptions/team", () => ({
  getOwnedTeamSubscription: deps.owned,
  getTeamMembershipForUser: async () => null,
  getTeamInviteDetails: async () => ({
    inviteKey: null,
    inviteState: "open",
    productName: "egghead Pro",
    ownerEmail: "owner@example.test",
    ownerName: "Owner",
  }),
}));
vi.mock("../../src/app/profile/actions", () => ({
  cancelMembership: vi.fn(),
  connectGithubAccount: vi.fn(),
  disconnectGithubAccount: vi.fn(),
  manageMembership: vi.fn(),
  signOutOfEgghead: vi.fn(),
  updateProfileName: vi.fn(),
}));
vi.mock("../../src/app/team/actions", () => ({
  acceptTeamInvite: vi.fn(),
  claimTeamSeat: vi.fn(),
  inviteTeamMember: vi.fn(),
  prepareTeamSeatReduction: vi.fn(),
  removeTeamMember: vi.fn(),
  renewTeamInviteLink: vi.fn(),
  requestTeamInviteSignIn: vi.fn(),
}));

vi.stubEnv("AUTH_SECRET", "synthetic-team-invite-secret");
const { default: LoginPage } = await import("../../src/app/login/page");
const { default: LogoutPage } = await import("../../src/app/logout/page");
const { default: ProfilePage } = await import("../../src/app/profile/page");
const { default: TeamPage } = await import("../../src/app/team/page");
const { default: InvitePage } = await import("../../src/app/team/invite/[token]/page");
const { createTeamInviteToken } = await import("../../src/subscriptions/team-invite-token");

const query = Promise.resolve({});
const invite = () => createTeamInviteToken("subscription-team", null, EMAIL);
const forms: [string, string, () => React.ReactNode, string][] = [
  ["/profile", "Sign out", () => ProfilePage({ searchParams: query }), "signed-out"],
  ["/logout", "Sign out", () => LogoutPage(), "signed-out"],
  ["/login", "Sign out", () => LoginPage({ searchParams: query }), "signed-out"],
  ["/profile", "Save display name", () => ProfilePage({ searchParams: query }), "changed"],
  ["/team", "Claim my seat", () => TeamPage({ searchParams: query }), "changed"],
  [
    "an invitation",
    "Accept team invitation",
    () => InvitePage({ params: Promise.resolve({ token: invite() }), searchParams: query }),
    "changed",
  ],
];

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", "0");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.example.test");
  deps.profile.mockResolvedValue({
    id: "owner",
    name: "Synthetic Owner",
    email: EMAIL,
    memberSince: null,
    publicProfilePath: "/u/owner",
    githubConnection: { connected: false, disconnectAllowed: false, blockedReason: null },
    memberGithub: "not-connected",
    emailSignInAvailable: false,
    learningAccess: { libraryWide: false, courseSpecific: [], legacyProQuarantined: false },
    learning: { lessonCount: 0, courseCount: 0, recentlyCompleted: [] },
  });
  deps.owned.mockResolvedValue({
    availableSeats: 2,
    capacityReviewRequired: false,
    capacityAccessKept: false,
    id: "team_row",
    inviteKey: null,
    members: [],
    ownerHasSeat: false,
    ownerId: "owner",
    productName: "egghead Pro",
    stripeSubscriptionId: "sub_team",
    totalSeats: 3,
    usedSeats: 1,
  });
});

it.each(forms)("%s: %s tells the header", async (_page, label, page, follows) => {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(page(), {
    onError: (error) => void errors.push(error),
  });
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(errors).toEqual([]);
  const sent = [...html.matchAll(/<form[^>]*>.*?<\/form>/gs)]
    .map(([form]) => form)
    .filter((form) => new RegExp(`<button[^>]*>${label}</button>`).test(form));
  expect(sent).toHaveLength(1);
  expect([...(sent[0] ?? "").matchAll(/data-follows="([^"]*)"/g)].map(([, how]) => how)).toEqual([
    follows,
  ]);
});
