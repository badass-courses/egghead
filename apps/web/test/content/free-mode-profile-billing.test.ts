import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({ billing: vi.fn(), profile: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "synthetic" }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => false,
  isGithubAuthConfigured: () => false,
  isGithubConnectAvailable: () => false,
}));
vi.mock("../../src/profile/data", () => ({ getPrivateAccountProfile: deps.profile }));
vi.mock("../../src/subscriptions/billing", () => ({ getMembershipBillingSummary: deps.billing }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: async () => null,
  getOwnedTeamSubscription: async () => null,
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubGlobal("React", React);
  deps.billing.mockResolvedValue(null);
  // Stop immediately after the real component's billing-read decision. We
  // test that control flow, not the many unrelated profile presentation fields.
  deps.profile.mockResolvedValue({
    get name() {
      throw new Error("after-billing-decision");
    },
  });
});

for (const freeMode of [true, false]) {
  it(`profile ${freeMode ? "skips" : "retains"} current-subscription price reads with free mode ${freeMode}`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", freeMode ? "1" : "0");
    const errors: unknown[] = [];
    const stream = await renderToReadableStream(
      ProfilePage({ searchParams: Promise.resolve({}) }),
      {
        onError(error) {
          errors.push(error);
          return "expected-test-boundary";
        },
      },
    );
    await new Response(stream).text();
    expect(
      errors.some((error) => error instanceof Error && error.message === "after-billing-decision"),
    ).toBe(true);
    expect(deps.billing).toHaveBeenCalledTimes(freeMode ? 0 : 1);
  });
}

it("says a display name was not saved", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.example.test");
  deps.profile.mockResolvedValue({
    id: "synthetic",
    name: "Synthetic",
    email: "synthetic@example.test",
    memberSince: null,
    publicProfilePath: "/profile/synthetic",
    githubConnection: { connected: false, disconnectAllowed: false },
    memberGithub: "not-connected",
    emailSignInAvailable: true,
    learningAccess: { libraryWide: false, courseSpecific: [], legacyProQuarantined: false },
    learning: { lessonCount: 0, courseCount: 0, recentlyCompleted: [] },
  });
  // Where the action sends a failed save.
  const searchParams = Promise.resolve({ error: "name-not-saved" });
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(ProfilePage({ searchParams }), {
    onError: (error) => void errors.push(error),
  });
  const html = await new Response(stream).text();
  expect(errors).toEqual([]);
  expect(html).toMatch(/role="alert">We could not update your display name. Try again.</);
  // The approved words beside the read-only email field.
  expect(html).toMatch(
    /id="profile-email-note">To change your email, write to support@egghead.io.</,
  );
});
