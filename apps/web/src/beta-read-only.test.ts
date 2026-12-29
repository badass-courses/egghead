import type { Adapter } from "@auth/core/adapters";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { register } from "./instrumentation";
import { getEggheadRuntime, isReadOnlyBeta } from "./runtime";

const mocks = vi.hoisted(() => ({
  authGet: vi.fn(() => Response.json({ session: null })),
  authPost: vi.fn(() => Response.json({ delegated: true })),
  builderGet: vi.fn(() => Response.json({ session: null })),
  builderPost: vi.fn(() => Response.json({ delegated: true })),
  inngestServe: vi.fn(() => Response.json({ delegated: true })),
  getSessionAndUser: vi.fn<NonNullable<Adapter["getSessionAndUser"]>>(async () => null),
  getUser: vi.fn<NonNullable<Adapter["getUser"]>>(async (id) => ({
    id,
    email: "fixture@example.test",
    emailVerified: null,
  })),
  query: vi.fn(async () => [[]]),
  execute: vi.fn(async () => [[]]),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  deleteSession: vi.fn(),
  updateProfile: vi.fn(),
  disconnectGithub: vi.fn(),
  completeLesson: vi.fn(),
  saveCourseReview: vi.fn(),
  suppressionLookup: vi.fn(async () => []),
}));

vi.mock("mysql2/promise", () => {
  const connection = { query: mocks.query, execute: mocks.execute };
  return {
    default: {
      createConnection: async () => connection,
      createPool: () => ({
        ...connection,
        getConnection: async () => connection,
        pool: { on: () => {} },
      }),
    },
  };
});
vi.mock("./server/auth", () => ({ GET: mocks.authGet, POST: mocks.authPost }));
vi.mock("./db/adapter", () => ({
  getCourseBuilderAdapter: () => mocks,
  getAuthCourseBuilderAdapter: () => mocks,
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.suppressionLookup }) }) }),
  }),
}));
vi.mock("./coursebuilder/config", () => ({
  handlers: { GET: mocks.builderGet, POST: mocks.builderPost },
}));
vi.mock("./subscriptions/webhook", () => ({ handleSubscriptionDeletion: async () => null }));
vi.mock("./inngest/config", () => ({ inngestConfig: {} }));
vi.mock("inngest/next", () => ({
  serve: () => ({ GET: mocks.inngestServe, POST: mocks.inngestServe, PUT: mocks.inngestServe }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("./coursebuilder/current-user", () => ({ getCurrentUser: async () => ({ id: "user" }) }));
vi.mock("./profile/data", () => ({ updatePrivateProfileName: mocks.updateProfile }));
vi.mock("./profile/github-disconnect", () => ({
  disconnectPrivateGithubAccount: mocks.disconnectGithub,
}));
vi.mock("./content/lesson", () => ({ getLessonById: async () => ({ id: "lesson" }) }));
vi.mock("./progress/resource-progress", () => ({ completeResourceForUser: mocks.completeLesson }));
vi.mock("./progress/course-progress", () => ({ saveCourseReviewForUser: mocks.saveCourseReview }));

function req(path: string, method = "GET") {
  return new NextRequest(`https://beta.example.test${path}`, { method });
}

beforeEach(() => {
  for (const key of [
    "EGGHEAD_RUNTIME",
    "EGGHEAD_AUTH_ENABLED",
    "VERCEL",
    "VERCEL_ENV",
    "VERCEL_PROJECT_NAME",
    "VERCEL_PROJECT_PRODUCTION_URL",
  ]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

describe("deployed runtime at Next startup", () => {
  it.each([
    ["VERCEL", "1", undefined],
    ["VERCEL_ENV", "preview", ""],
    ["VERCEL_ENV", "production", "   "],
  ])("defaults to read-only beta on %s=%s without a runtime", (key, marker, runtime) => {
    vi.stubEnv(key, marker);
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    expect(register).not.toThrow();
    expect(getEggheadRuntime()).toBe("beta");
    expect(isReadOnlyBeta()).toBe(true);
  });

  it("fails startup for production runtime on beta", () => {
    vi.stubEnv("VERCEL_PROJECT_NAME", "beta-egghead");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    expect(register).toThrow("The beta Vercel project cannot use production runtime");
    expect(getEggheadRuntime).toThrow("The beta Vercel project cannot use production runtime");
  });

  it("honors Vercel local fixture settings without opening writes", async () => {
    vi.stubEnv("VERCEL_PROJECT_NAME", "beta-egghead");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    vi.stubEnv("DATABASE_URL", "mysql://root:fixture@127.0.0.1:3307/egghead_test");
    const db = await import("./db/local-docker");
    expect(register).not.toThrow();
    expect(getEggheadRuntime()).toBe("local");
    expect(isReadOnlyBeta()).toBe(true);
    expect(db.commerceWritesAreAllowed()).toBe(false);
    await expect(import("../drizzle.config")).rejects.toThrow(
      "Web schema tools require local Docker",
    );
  });

  it("also recognizes beta by the platform production hostname", () => {
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "beta.egghead.io");
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    expect(register).toThrow("The beta Vercel project cannot use production runtime");
    expect(getEggheadRuntime).toThrow("The beta Vercel project cannot use production runtime");
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    expect(register).not.toThrow();
    expect(getEggheadRuntime()).toBe("beta");
    expect(isReadOnlyBeta()).toBe(true);
  });

  it("keeps local defaults and permits explicit production on a different project", () => {
    expect(getEggheadRuntime()).toBe("local");
    expect(isReadOnlyBeta()).toBe(false);
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_NAME", "egghead-web");
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    expect(register).not.toThrow();
    expect(getEggheadRuntime()).toBe("production");
    expect(isReadOnlyBeta()).toBe(false);
  });

  it("rejects unknown runtime values at startup instead of falling back", () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "prodution");
    expect(register).toThrow("Unsupported EGGHEAD_RUNTIME");
    expect(getEggheadRuntime).toThrow("Unsupported EGGHEAD_RUNTIME");
    vi.stubEnv("VERCEL", "1");
    expect(register).toThrow("Unsupported EGGHEAD_RUNTIME");
    expect(getEggheadRuntime).toThrow("Unsupported EGGHEAD_RUNTIME");
  });
});

describe("beta read-only boundaries", () => {
  it("does not load the web schema config for either a beta runtime or a remote target", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
    vi.stubEnv("DATABASE_URL", "mysql://reader:fixture@aws.connect.psdb.cloud/egghead");
    await expect(import("../drizzle.config")).rejects.toThrow(
      "Web schema tools require local Docker",
    );
    vi.resetModules();
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    await expect(import("../drizzle.config")).rejects.toThrow("Refusing non-local MySQL URL");
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "mysql://root:fixture@127.0.0.1:3307/egghead_test");
    await expect(import("../drizzle.config")).resolves.toHaveProperty("default.dialect", "mysql");
  });

  it.each([undefined, "1"])("keeps the shared pool read-only with auth flag %s", async (flag) => {
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
    vi.stubEnv("EGGHEAD_DB_READ_ONLY", undefined);
    vi.stubEnv("DATABASE_URL", "mysql://reader:fixture@aws.connect.psdb.cloud/egghead");
    const db = await import("./db/local-docker");
    const pool = db.getEggheadMysqlPool();
    await pool.query("SELECT 1");
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenCalledWith("SELECT 1");
    expect(() => pool.execute("UPDATE egghead_User SET name = 'fixture'")).toThrow(/non-read/);
    const checkedOut = await pool.getConnection();
    const direct = await db.createEggheadMysqlConnection();
    expect(() => checkedOut.execute("CREATE TABLE fixture (id INT)")).toThrow(/non-read/);
    expect(() => direct.execute("DELETE FROM egghead_User")).toThrow(/non-read/);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([undefined, "1"])("keeps commerce and Inngest fenced with auth flag %s", async (flag) => {
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
    vi.stubEnv("VERCEL_ENV", "preview");
    const cb = await import("./app/api/coursebuilder/[...nextCourseBuilder]/route");
    const inngest = await import("./app/api/inngest/route");
    expect(await (await cb.POST(req("/api/coursebuilder/webhook/stripe", "POST"))).json()).toEqual({
      received: true,
      skipped: "writes-blocked",
    });
    expect((await cb.POST(req("/api/coursebuilder/other", "POST"))).status).toBe(404);
    expect((await cb.GET(req("/api/coursebuilder/checkout/stripe"))).status).toBe(404);
    expect((await cb.GET(req("/api/coursebuilder/prices-formatted"))).status).toBe(404);
    expect((await cb.POST(req("/api/coursebuilder/prices-formatted", "POST"))).status).toBe(404);
    expect((await cb.GET(req("/api/coursebuilder/session"))).status).toBe(200);
    expect(mocks.builderGet).toHaveBeenCalledOnce();
    expect(mocks.builderPost).not.toHaveBeenCalled();
    expect((await inngest.GET(req("/api/inngest"), {})).status).toBe(404);
    expect((await inngest.PUT(req("/api/inngest", "PUT"), {})).status).toBe(404);
    expect((await inngest.POST(req("/api/inngest", "POST"), {})).status).toBe(404);
    expect(mocks.inngestServe).not.toHaveBeenCalled();
  });

  it("returns a signed-out session and 404s other Auth.js requests in beta", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    const auth = await import("./app/api/auth/[...nextauth]/route");
    const session = await auth.GET(req("/api/auth/session"));
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({ user: null });
    expect(session.headers.get("cache-control")).toBe("no-store");
    const blocked = await Promise.all([
      auth.GET(req("/api/auth/csrf")),
      auth.GET(req("/api/auth/providers")),
      auth.GET(req("/api/auth/signin")),
      auth.GET(req("/api/auth/callback/github?code=fixture")),
      auth.POST(req("/api/auth/session", "POST")),
      auth.POST(req("/api/auth/signin/postmark", "POST")),
    ]);
    expect(blocked.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect(mocks.authGet).not.toHaveBeenCalled();
    expect(mocks.authPost).not.toHaveBeenCalled();
  });

  it("delegates only Auth.js endpoints when beta auth is explicitly enabled", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    const auth = await import("./app/api/auth/[...nextauth]/route");
    const read = req("/api/auth/providers");
    const write = req("/api/auth/signin/postmark", "POST");
    expect((await auth.GET(read)).status).toBe(200);
    expect((await auth.POST(write)).status).toBe(200);
    expect(mocks.authGet).toHaveBeenCalledWith(read);
    expect(mocks.authPost).toHaveBeenCalledWith(write);
    expect(isReadOnlyBeta()).toBe(true);
    expect(getEggheadRuntime()).toBe("beta");
  });

  it("still delegates Auth.js requests outside beta", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    const auth = await import("./app/api/auth/[...nextauth]/route");
    const read = req("/api/auth/session");
    const write = req("/api/auth/signin/postmark", "POST");
    await auth.GET(read);
    await auth.POST(write);
    expect(mocks.authGet.mock.calls).toEqual([[read]]);
    expect(mocks.authPost.mock.calls).toEqual([[write]]);
  });

  it("keeps the cookie of a session that couldn't be read in beta sign-in too", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    const auth = await import("./app/api/auth/[...nextauth]/route");
    const { noteSessionReadFailed } = await import("./coursebuilder/session-read");
    const headers = { "set-cookie": "authjs.session-token=; Max-Age=0" };
    mocks.authGet.mockImplementationOnce(() => {
      noteSessionReadFailed();
      return Response.json(null, { headers });
    });
    const unread = await auth.GET(req("/api/auth/session"));
    expect([unread.status, unread.headers.getSetCookie()]).toEqual([503, []]);
    mocks.authGet.mockImplementationOnce(() => Response.json(null, { headers }));
    const gone = await auth.GET(req("/api/auth/session"));
    expect([gone.status, gone.headers.getSetCookie().length]).toEqual([200, 1]);
  });

  it("leaves every other Auth.js answer alone after a failed session read", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    const auth = await import("./app/api/auth/[...nextauth]/route");
    const { noteSessionReadFailed } = await import("./coursebuilder/session-read");
    const headers = { "set-cookie": "authjs.session-token=; Max-Age=0" };
    const answer = () => {
      noteSessionReadFailed();
      return Response.json(null, { headers });
    };
    mocks.authGet.mockImplementationOnce(answer);
    mocks.authPost.mockImplementationOnce(answer).mockImplementationOnce(answer);
    const answers = await Promise.all([
      auth.GET(req("/api/auth/csrf")),
      auth.POST(req("/api/auth/signout", "POST")),
      auth.POST(req("/api/auth/callback/postmark", "POST")),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(answers.map(({ headers: sent }) => sent.getSetCookie().length)).toEqual([1, 1, 1]);
  });

  it("disables GitHub and magic links with keys present without dropping session reads", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("AUTH_SECRET", "fixture-secret");
    vi.stubEnv("SEND_EMAILS", "true");
    vi.stubEnv("POSTMARK_API_KEY", "fixture-postmark");
    vi.stubEnv("POSTMARK_FROM_EMAIL", "fixture@example.test");
    vi.stubEnv("GITHUB_CLIENT_ID", "fixture-github");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "fixture-github-secret");
    const { authConfig, isEmailAuthConfigured, isGithubAuthConfigured } =
      await import("./coursebuilder/auth-config");
    const { sendEmail } = await import("./coursebuilder/email-delivery");
    expect(isEmailAuthConfigured()).toBe(false);
    expect(isGithubAuthConfigured()).toBe(false);
    expect(authConfig.providers).toEqual([]);
    const known = {
      user: { id: "user", email: "fixture@example.test", emailVerified: null },
      session: { userId: "user", sessionToken: "session", expires: new Date(2_000_000_000_000) },
    };
    mocks.getSessionAndUser.mockResolvedValueOnce(known);
    await expect(authConfig.adapter.getSessionAndUser?.("session")).resolves.toEqual(known);
    expect(mocks.getSessionAndUser).toHaveBeenCalledWith("session");
    await expect(
      authConfig.adapter.updateSession?.({ sessionToken: "session" }),
    ).resolves.toBeNull();
    await authConfig.adapter.deleteSession?.("session");
    await expect(
      authConfig.adapter.createSession?.({
        sessionToken: "session",
        userId: "user",
        expires: new Date(0),
      }),
    ).rejects.toThrow("Beta cannot create sessions");
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.updateSession).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    const fetchEmail = vi.fn<typeof fetch>();
    const log = vi.fn();
    await expect(
      sendEmail(
        { from: "fixture", to: "fixture", subject: "fixture", text: "fixture", html: "fixture" },
        { apiKey: "fixture", fetchEmail, log },
      ),
    ).resolves.toEqual({ status: "disabled" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("enables configured providers and session creation, without progress import or tombstone lift", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
    vi.stubEnv("AUTH_SECRET", "synthetic-secret");
    vi.stubEnv("SEND_EMAILS", "true");
    vi.stubEnv("POSTMARK_API_KEY", "synthetic-postmark");
    vi.stubEnv("POSTMARK_FROM_EMAIL", "fixture@example.test");
    vi.stubEnv("GITHUB_CLIENT_ID", "synthetic-github");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "synthetic-github-secret");
    const progress = await import("./progress/anonymous-lesson-progress");
    const claim = vi.spyOn(progress, "claimAnonymousLessonCompletions");
    const { authConfig, isEmailAuthConfigured, isGithubAuthConfigured } =
      await import("./coursebuilder/auth-config");
    expect(isEmailAuthConfigured()).toBe(true);
    expect(isGithubAuthConfigured()).toBe(true);
    expect(
      authConfig.providers.map((provider) =>
        typeof provider === "function" ? provider().id : provider.id,
      ),
    ).toEqual(["github", "postmark"]);
    const session = { sessionToken: "synthetic", userId: "user", expires: new Date("2030-01-01") };
    mocks.createSession.mockResolvedValueOnce(session);
    await expect(authConfig.adapter.createSession?.(session)).resolves.toEqual(session);
    await authConfig.events.signIn({
      user: { id: "user", email: "fixture@example.test" },
      isNewUser: false,
      account: null,
    });
    await expect(
      authConfig.callbacks.signIn({
        user: { id: "user", email: "fixture@example.test" },
        // Auth.js sets an email account's providerAccountId to the requested email.
        account: { provider: "postmark", type: "email", providerAccountId: "fixture@example.test" },
        email: { verificationRequest: false },
      }),
    ).resolves.toBe(true);
    expect(claim).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(isReadOnlyBeta()).toBe(true);
  });

  it.each([undefined, "1"])(
    "keeps the billing portal and workshop checkout fenced with auth flag %s",
    async (flag) => {
      vi.stubEnv("EGGHEAD_RUNTIME", "beta");
      vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
      vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
      vi.stubEnv("DATABASE_URL", "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead");
      const { getMembershipBillingPortalUrl } = await import("./subscriptions/billing");
      const { startWorkshopCheckout } = await import("./workshops/checkout");
      const { membershipWritesAllowed } = await import("./subscriptions/write-policy");
      await expect(getMembershipBillingPortalUrl("synthetic-user")).resolves.toBeNull();
      await expect(startWorkshopCheckout(new FormData())).rejects.toThrow(/commerce writes/);
      expect(membershipWritesAllowed()).toBe(false);
      expect(mocks.execute).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "1"])(
    "keeps profile, progress and reviews fenced with auth flag %s",
    async (flag) => {
      vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
      vi.stubEnv("EGGHEAD_RUNTIME", "beta");
      const profile = await import("./app/profile/actions");
      const { setLessonCompletion } = await import("./progress/lesson-progress-action");
      const { submitCourseReview } = await import("./progress/course-progress-action");
      await expect(profile.updateProfileName(new FormData())).rejects.toThrow("redirect:/profile");
      await expect(profile.disconnectGithubAccount()).resolves.toEqual({ status: "unauthorized" });
      await expect(
        setLessonCompletion({
          resourceId: "lesson",
          completed: true,
          source: "lesson_player_ended",
        }),
      ).resolves.toMatchObject({ status: "failed" });
      await expect(
        submitCourseReview({
          courseId: "course",
          courseSlug: "course",
          rating: 6,
          comment: "Good",
        }),
      ).resolves.toMatchObject({ status: "failed" });
      expect(mocks.updateProfile).not.toHaveBeenCalled();
      expect(mocks.disconnectGithub).not.toHaveBeenCalled();
      expect(mocks.completeLesson).not.toHaveBeenCalled();
      expect(mocks.saveCourseReview).not.toHaveBeenCalled();
    },
  );
});
