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
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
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
  hasLessonsToSaveFor: async () => false,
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
import { SignInButton } from "../../src/app/signin/link/sign-in-button";
import { feedbackForResult } from "../../src/progress/lesson-progress-provider";
import { getLessonProgressSnapshot } from "../../src/content/lesson-progress-read";

const pausedCopy = "Accounts are paused";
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

it("reserves the sign-in panel without exposing a form while the session is pending", () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "0");
  const html = renderToStaticMarkup(<LoginPage searchParams={new Promise(() => {})} />);
  expect(html).toContain("Checking your session");
  expect(html).toContain("<span skullet-bar");
  expect(html).not.toContain("<form");
});

for (const value of ["1", undefined, "0", "true"]) {
  it(`server layout passes flag ${value} through the real client nav`, () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    const html = renderToStaticMarkup(<RootLayout>Content</RootLayout>);
    expect(html.includes('href="/profile"')).toBe(value !== "1");
    expect(html.includes('href="mailto:support@egghead.io"')).toBe(value === "1");
    expect(html).not.toContain(pausedCopy);
    expect(html).not.toContain("old account");
  });

  it(`login and check-your-email preserve the requested mode for flag ${value}`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    if (value === "1") {
      expect(() => LoginPage({ searchParams: Promise.resolve({}) })).toThrow("NEXT_REDIRECT:/");
      expect(() => CheckYourEmailPage()).toThrow("NEXT_REDIRECT:/");
      expect(mocks.session).not.toHaveBeenCalled();
      return;
    }
    const stream = await renderToReadableStream(<LoginPage searchParams={Promise.resolve({})} />);
    await stream.allReady;
    const login = await new Response(stream).text();
    const email = renderToStaticMarkup(<CheckYourEmailPage />);
    for (const html of [login, email]) expect(html).not.toContain(pausedCopy);
    expect(login).not.toContain('href="mailto:support@egghead.io"');
    {
      expect(login).toContain("Sign-in is temporarily unavailable.");
      expect(email).toContain("If we have an account for that address");
    }
  });
}

it("check-your-email promises a link only to an address with an account, and says what to do next", () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "0");
  const html = renderToStaticMarkup(<CheckYourEmailPage />);
  expect(
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).toBe(
    [
      "Sign in",
      "Check your email",
      "If we have an account for that address, a sign-in link is on its way.",
      "Open the link in our newest sign-in email. If the page says “One more step”, press “Finish signing in”.",
      "It can take a minute. If no new email comes, an earlier one may still work: each link works once, within 24 hours.",
      "No email at all? Check your spam folder, then try any other address you’ve used with egghead, such as the one on your GitHub account.",
      "Still nothing? Email support@egghead.io and we’ll look for your account.",
      "Free lessons play without signing in.",
    ].join(" "),
  );
  expect(html).toContain('href="mailto:support@egghead.io"');
  // It quotes the page behind the link, so both have to say the same.
  const button = renderToStaticMarkup(
    <SignInButton name="t" next="/" signedInAs={null} value="code" />,
  );
  const quoted = [/<h1[^>]*>([^<]+)</, /<button[^>]*>([^<]+)</].map(
    (words) => words.exec(button)?.[1],
  );
  expect([...html.matchAll(/“([^”]+)”/g)].map(([, words]) => words)).toEqual(quoted);
  // No request input: the page can't tell one address from another.
  expect(CheckYourEmailPage).toHaveLength(0);
});

for (const status of [
  "anonymous_saved",
  "anonymous_limit_reached",
  "authentication_required",
] as const) {
  it(`${status}: signed-out feedback points to sign-in, and in free mode it doesn't`, () => {
    const result = { status, promptCourseReview: false } as const;
    expect(feedbackForResult(result, true, true).message ?? "").not.toContain("Sign in");
    if (status === "anonymous_saved") {
      expect(feedbackForResult(result, true, false).message).toContain("Sign in");
      expect(feedbackForResult(result, true, true).message).toBe("Lesson watched.");
    } else {
      expect(feedbackForResult(result, true, false).message).toBe(
        "This lesson wasn’t saved. Sign in to save your progress.",
      );
      expect(feedbackForResult(result, false, false).message).toBe(
        "This change wasn’t saved. Sign in to save your progress.",
      );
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
