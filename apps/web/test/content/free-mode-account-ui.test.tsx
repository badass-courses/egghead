import * as React from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUser: vi.fn(), session: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  // Keep the mobile menu open so both nav entry points render in the test.
  useState: (initial: unknown) => [initial === false ? true : initial, vi.fn()],
}));
vi.mock("next/font/google", () => ({ Nunito: () => ({}), Caveat: () => ({}) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => false,
  isGithubAuthConfigured: () => false,
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: mocks.currentUser,
  getCurrentUserFromRequest: mocks.session,
}));
vi.mock("../../src/server/auth", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInFromOwnForm: vi.fn() }));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  readAnonymousCompletedLessonIds: async () => [],
}));
vi.mock("../../src/progress/resource-progress", () => ({
  readCompletedResourceIdsForUser: vi.fn(),
}));
vi.mock("../../src/progress/lesson-progress-action", () => ({ setLessonCompletion: vi.fn() }));
vi.mock("../../src/progress/course-completion-review", () => ({ CourseCompletionReview: vi.fn() }));

import { SiteNavView } from "../../src/app/site-nav";
import RootLayout from "../../src/app/layout";
import LoginPage from "../../src/app/login/page";
import CheckYourEmailPage from "../../src/app/check-your-email/page";
import { feedbackForResult } from "../../src/progress/lesson-progress-provider";
import { getLessonProgressSnapshot } from "../../src/content/lesson-progress-read";

const pausedCopy = "egghead is free to watch. Accounts are paused; no sign-in needed.";
const supportCopy =
  "Need to cancel, get a refund, or ask about your old progress? Email support@egghead.io.";
const footerSupportCopy = "Questions about your old account or billing? support@egghead.io";
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  mocks.currentUser.mockResolvedValue(null);
  mocks.session.mockResolvedValue({ user: null });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

for (const accountState of ["unknown", "anonymous", "authenticated"] as const) {
  it(`free mode removes both desktop and mobile ${accountState} nav entries`, () => {
    const html = renderToStaticMarkup(
      <SiteNavView accountState={accountState} freeMode pathname={null} />,
    );
    expect(html).toContain("Close menu");
    expect(html).not.toContain('href="/profile"');
    expect(html).not.toContain("Sign in");
    expect(html).not.toContain(">Account<");
  });
}

it("flag-off navigation retains both account entries", () => {
  const html = renderToStaticMarkup(
    <SiteNavView accountState="anonymous" freeMode={false} pathname={null} />,
  );
  expect(html.match(/href="\/profile"/g)).toHaveLength(2);
  expect(html.match(/Sign in/g)).toHaveLength(2);
});

for (const value of ["1", undefined, "0", "true"]) {
  it(`server layout passes flag ${value} through the real client nav`, () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    const html = renderToStaticMarkup(<RootLayout>Content</RootLayout>);
    expect(html.includes('href="/profile"')).toBe(value !== "1");
    expect(html.replace(/<[^>]*>/g, "").includes(footerSupportCopy)).toBe(value === "1");
    expect(html.includes('href="mailto:support@egghead.io"')).toBe(value === "1");
  });

  it(`login and check-your-email preserve the requested mode for flag ${value}`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    const stream = await renderToReadableStream(<LoginPage searchParams={Promise.resolve({})} />);
    await stream.allReady;
    const login = await new Response(stream).text();
    const email = renderToStaticMarkup(<CheckYourEmailPage />);
    for (const html of [login, email]) {
      if (value === "1") {
        expect(html).toContain(pausedCopy);
        expect(html.replace(/<[^>]*>/g, "")).toContain(supportCopy);
        expect(html).toContain('href="mailto:support@egghead.io"');
        expect(html).toContain('href="/"');
        expect(html).not.toContain("Please try again later");
        expect(html).not.toContain("check your spam folder");
      } else {
        expect(html).not.toContain(pausedCopy);
        expect(html.replace(/<[^>]*>/g, "")).not.toContain(supportCopy);
        expect(html).not.toContain('href="mailto:support@egghead.io"');
      }
    }
    if (value === "1") expect(mocks.session).not.toHaveBeenCalled();
    else {
      expect(login).toContain("Sign-in is temporarily unavailable.");
      expect(email).toContain("Use the link in the email to finish signing in.");
    }
  });
}

for (const status of [
  "anonymous_saved",
  "anonymous_limit_reached",
  "authentication_required",
] as const) {
  it(`free mode removes the ${status} sign-in prompt without changing flag-off feedback`, () => {
    const result = { status, promptCourseReview: false } as const;
    expect(feedbackForResult(result, true, true).message ?? "").not.toContain("Sign in");
    expect(feedbackForResult(result, true, false).message).toContain("Sign in");
    if (status === "anonymous_saved") {
      expect(feedbackForResult(result, true, true).message).toBe("Lesson watched.");
    } else {
      expect(feedbackForResult(result, true, true).message).toBeNull();
    }
  });
}

for (const value of ["1", undefined, "0", "true"]) {
  it(`passes the server free-mode decision to progress UI for flag ${value}`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    expect((await getLessonProgressSnapshot([])).freeMode).toBe(value === "1");
  });
}
