/**
 * GitHub account-linking contract.
 *
 * Drives the real Auth.js request handler (CSRF, sign-in redirect, PKCE
 * cookie, OAuth callback, database session) with the shipped egghead GitHub
 * provider and auth callbacks. GitHub itself is replaced by a fake `fetch`.
 *
 * Store: in-memory by default. With `AUTH_LINKING_MYSQL_URL` set to a
 * disposable local MySQL (loopback host, database ending `_test`, loaded from
 * `apps/builder-egghead/test/fixtures/live-schema.sql`) and a synthetic
 * `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`, every scenario runs against the
 * shipped `createAuthJsAdapter(getCourseBuilderAdapter())` instead:
 * `pnpm auth:linking:mysql-test` loads the schema. Live has the key and the
 * suppression table; without either, the erasure guard refuses every token.
 *
 * Every identity here is a throwaway fixture; no real GitHub account is used.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, afterEach, beforeEach, test, type TestContext } from "node:test";
import { Auth } from "@auth/core";
import GithubProvider, { type GitHubEmail } from "@auth/core/providers/github";
import PostmarkProvider from "@auth/core/providers/postmark";
import type { NextAuthConfig } from "next-auth";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LoginErrorAlert } from "../../src/app/login/login-error";
import { createAuthConfig } from "../../src/coursebuilder/auth-config-factory";
import {
  createGithubProvider,
  GITHUB_EMAIL_UNVERIFIED_ERROR,
  GITHUB_OAUTH_SCOPE,
  selectVerifiedGithubEmail,
} from "../../src/coursebuilder/github-provider";
import { createMemoryAuthStore, type AuthStore } from "./auth-store";
import { createMysqlAuthStore } from "./mysql-auth-store";

const BASE_URL = "http://localhost:3008";
const SECRET = "auth-linking-contract-secret-not-a-real-secret";

const mysqlUrl = process.env["AUTH_LINKING_MYSQL_URL"];
const store: AuthStore = mysqlUrl ? await createMysqlAuthStore(mysqlUrl) : createMemoryAuthStore();

type FakeGithubIdentity = {
  id: number;
  login: string;
  email: string | null;
  emails: GitHubEmail[];
  emailsStatus?: number;
};

class CookieJar {
  private readonly cookies = new Map<string, string>();

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  absorb(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = cookie.split(";");
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = attributes.some((attribute) => {
        const [key = "", rawValue = ""] = attribute.split("=");
        const normalizedKey = key.trim().toLowerCase();
        if (normalizedKey === "max-age") return Number(rawValue) <= 0;
        if (normalizedKey === "expires") return Date.parse(rawValue) <= Date.now();
        return false;
      });
      if (expired || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}

type TestAuthConfig = ReturnType<typeof createAuthConfig> & {
  basePath: string;
  logger: { error: (error: Error) => void };
};

/** Refusals are expected here; collect them instead of printing them as failures. */
const authErrors: string[] = [];
/** What went wrong underneath, in the words of the code that refused. */
const authCauses: string[] = [];
const quietLogger = {
  error: (error: Error) => {
    authErrors.push(error.name);
    const cause: unknown = Reflect.get(Object(error.cause), "err");
    if (cause instanceof Error) authCauses.push(cause.message);
  },
};

const recordingPostmark = (sentLinks: string[]) =>
  PostmarkProvider({
    apiKey: "test-postmark-key",
    from: "egghead test <no-reply@egghead.local>",
    sendVerificationRequest: async ({ url }) => {
      sentLinks.push(url);
    },
  });

function eggheadConfig(
  sentLinks: string[] = [],
  emailProvider: NextAuthConfig["providers"][number] = recordingPostmark(sentLinks),
): TestAuthConfig {
  return {
    ...createAuthConfig({
      adapter: store.adapter,
      providers: [
        createGithubProvider({ clientId: "test-client", clientSecret: "test-client-secret" }),
        emailProvider,
      ],
      secret: SECRET,
    }),
    basePath: "/api/auth",
    logger: quietLogger,
  };
}

/** Stock Auth.js GitHub provider with email linking, no verified-email check. */
function stockProviderConfig(): TestAuthConfig {
  return {
    ...createAuthConfig({
      adapter: store.adapter,
      providers: [
        GithubProvider({
          clientId: "test-client",
          clientSecret: "test-client-secret",
          allowDangerousEmailAccountLinking: true,
        }),
      ],
      secret: SECRET,
    }),
    basePath: "/api/auth",
    logger: quietLogger,
  };
}

const realFetch = globalThis.fetch;
let githubIdentity: FakeGithubIdentity | null = null;

beforeEach(async () => {
  await store.reset();
  authErrors.length = 0;
  authCauses.length = 0;
  githubIdentity = null;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "gho_test_token", token_type: "bearer", scope: "" });
    }
    if (!githubIdentity) return realFetch(input, init);
    if (url === "https://api.github.com/user") {
      return Response.json({
        id: githubIdentity.id,
        login: githubIdentity.login,
        name: null,
        email: githubIdentity.email,
        avatar_url: "https://avatars.example.test/u.png",
      });
    }
    if (url === "https://api.github.com/user/emails") {
      const status = githubIdentity.emailsStatus ?? 200;
      return status === 200
        ? Response.json(githubIdentity.emails)
        : Response.json({ message: "Resource not accessible by integration" }, { status });
    }
    throw new Error(`Unexpected fetch in auth contract: ${url}`);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

after(async () => {
  await store.reset();
  await store.close();
});

async function authRequest(
  config: TestAuthConfig,
  jar: CookieJar,
  path: string,
  init: { method?: string; body?: URLSearchParams } = {},
) {
  const headers = new Headers({ cookie: jar.header() });
  if (init.body) headers.set("content-type", "application/x-www-form-urlencoded");
  const response = await Auth(
    new Request(`${BASE_URL}/api/auth${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body ? { body: init.body } : {}),
    }),
    config,
  );
  jar.absorb(response);
  return response;
}

async function csrfToken(config: TestAuthConfig, jar: CookieJar) {
  const body: unknown = await (await authRequest(config, jar, "/csrf")).json();
  if (typeof body !== "object" || body === null || !("csrfToken" in body)) {
    throw new Error("Missing CSRF token");
  }
  return String(body.csrfToken);
}

async function signInWithGithub(
  config: TestAuthConfig,
  jar: CookieJar,
  identity: FakeGithubIdentity,
  issuer?: string,
) {
  const token = await csrfToken(config, jar);
  const start = await authRequest(config, jar, "/signin/github", {
    method: "POST",
    body: new URLSearchParams({ csrfToken: token, callbackUrl: `${BASE_URL}/profile` }),
  });
  const authorizeUrl = new URL(start.headers.get("location") ?? "");
  assert.equal(authorizeUrl.origin, "https://github.com");

  githubIdentity = identity;
  const callbackParams = new URLSearchParams({ code: "fake-github-code" });
  const state = authorizeUrl.searchParams.get("state");
  if (state) callbackParams.set("state", state);
  if (issuer) callbackParams.set("iss", issuer);
  const callback = await authRequest(config, jar, `/callback/github?${callbackParams}`);
  githubIdentity = null;

  return {
    authorizeUrl,
    landed: new URL(callback.headers.get("location") ?? "", BASE_URL),
  };
}

async function signInWithMagicLink(
  config: TestAuthConfig,
  jar: CookieJar,
  email: string,
  sentLinks: string[],
) {
  const token = await csrfToken(config, jar);
  await authRequest(config, jar, "/signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ csrfToken: token, email, callbackUrl: `${BASE_URL}/profile` }),
  });
  const link = sentLinks.at(-1);
  if (!link) throw new Error("No magic link was sent");
  const linkUrl = new URL(link);
  return authRequest(config, jar, linkUrl.pathname.replace("/api/auth", "") + linkUrl.search);
}

async function sessionUserId(config: TestAuthConfig, jar: CookieJar) {
  const body: unknown = await (await authRequest(config, jar, "/session")).json();
  if (typeof body !== "object" || body === null || !("user" in body)) return null;
  const { user } = body;
  if (typeof user !== "object" || user === null || !("id" in user)) return null;
  return String(user.id);
}

const githubOwner = (githubId: number) => store.accountOwner("github", String(githubId));

const EXISTING_EMAIL = "existing@example.test";

/** A GitHub account holding the existing user's address, never verified at GitHub. */
const unverifiedHolder: FakeGithubIdentity = {
  id: 90_001,
  login: "throwaway-unverified",
  email: null,
  emails: [{ email: EXISTING_EMAIL, primary: true, verified: false, visibility: "private" }],
};

/** The same person's GitHub account with the address verified at GitHub. */
const verifiedOwner: FakeGithubIdentity = {
  ...unverifiedHolder,
  login: "throwaway-verified",
  emails: [{ email: EXISTING_EMAIL, primary: true, verified: true, visibility: "private" }],
};

const name = (scenario: string) => `[${store.name}] ${scenario}`;

void test(
  name("stock Auth.js GitHub provider links an unverified address (why the check exists)"),
  async () => {
    const existing = await store.seedUser(EXISTING_EMAIL);
    const config = stockProviderConfig();
    const jar = new CookieJar();

    const { landed } = await signInWithGithub(config, jar, unverifiedHolder);

    assert.equal(landed.pathname, "/profile");
    assert.equal(await sessionUserId(config, jar), existing);
    assert.equal(await githubOwner(unverifiedHolder.id), existing);
  },
);

void test(name("the GitHub provider requests the read:user user:email scope"), async () => {
  const { authorizeUrl } = await signInWithGithub(eggheadConfig(), new CookieJar(), verifiedOwner);

  assert.equal(GITHUB_OAUTH_SCOPE, "read:user user:email");
  assert.equal(authorizeUrl.searchParams.get("scope"), GITHUB_OAUTH_SCOPE);
});

void test(name("a verified matching GitHub email links to the existing user"), async () => {
  const existing = await store.seedUser(EXISTING_EMAIL);
  const config = eggheadConfig();
  const jar = new CookieJar();

  const { landed } = await signInWithGithub(config, jar, verifiedOwner);

  assert.equal(landed.pathname, "/profile");
  assert.equal(await sessionUserId(config, jar), existing);
  assert.equal(await githubOwner(verifiedOwner.id), existing);
  assert.equal(await store.userCount(), 1);
  // The erasure pass takes a GitHub link without a token as one no sign-in wrote
  // (scripts/erasure-cb-github-link.ts). Stop storing it, and that rule is wrong.
  assert.equal(await store.accountToken("github", String(verifiedOwner.id)), "gho_test_token");

  const later = new CookieJar();
  await signInWithGithub(config, later, verifiedOwner);
  assert.equal(await sessionUserId(config, later), existing);
});

// GitHub may add its own address to the answer as `iss` (RFC 9207).
for (const [label, issuer, accepted] of [
  ["GitHub's own `iss`", "https://github.com/login/oauth", true],
  ["another site's `iss`", "https://github.example.test", false],
  ["no `iss`", undefined, true],
] as const) {
  void test(
    name(`a GitHub answer with ${label} is ${accepted ? "accepted" : "refused"}`),
    async () => {
      const existing = await store.seedUser(EXISTING_EMAIL);
      const config = eggheadConfig();
      const jar = new CookieJar();

      const { landed } = await signInWithGithub(config, jar, verifiedOwner, issuer);

      assert.equal(landed.pathname, accepted ? "/profile" : "/login");
      assert.equal(landed.searchParams.has("error"), !accepted);
      assert.equal(await sessionUserId(config, jar), accepted ? existing : null);
      assert.equal(await githubOwner(verifiedOwner.id), accepted ? existing : null);
      // Refused for that address, and not for some other reason.
      assert.deepEqual(authErrors, accepted ? [] : ["CallbackRouteError"]);
      assert.deepEqual(
        authCauses,
        accepted ? [] : ['unexpected "iss" (issuer) response parameter value'],
      );
    },
  );
}

void test(name("a GitHub email differing only in case links to the same user"), async () => {
  const mixedCase = await store.seedUser("Mixed.Case@Example.test");
  const lowerCase = await store.seedUser("lower@example.test");
  const config = eggheadConfig();

  const first = new CookieJar();
  await signInWithGithub(config, first, {
    id: 61_001,
    login: "case-one",
    email: null,
    emails: [
      { email: "mixed.case@example.test", primary: true, verified: true, visibility: "private" },
    ],
  });
  const second = new CookieJar();
  await signInWithGithub(config, second, {
    id: 61_002,
    login: "case-two",
    email: " LOWER@Example.TEST ",
    emails: [{ email: "LOWER@Example.TEST", primary: true, verified: true, visibility: "public" }],
  });

  assert.equal(await sessionUserId(config, first), mixedCase);
  assert.equal(await sessionUserId(config, second), lowerCase);
  assert.equal(await store.userCount(), 2);
});

void test(
  name("an unverified GitHub email does not link and gets the verify-email message"),
  async () => {
    await store.seedUser(EXISTING_EMAIL);
    const config = eggheadConfig();
    const jar = new CookieJar();

    const { landed } = await signInWithGithub(config, jar, unverifiedHolder);

    assert.equal(landed.pathname, "/login");
    assert.equal(landed.searchParams.get("error"), GITHUB_EMAIL_UNVERIFIED_ERROR);
    assert.equal(await sessionUserId(config, jar), null);
    assert.equal(await store.accountCount(), 0);
    assert.equal(await store.userCount(), 1);
  },
);

void test(name("a GitHub account with no email gets the verify-email message"), async () => {
  const config = eggheadConfig();
  const jar = new CookieJar();

  const { landed } = await signInWithGithub(config, jar, {
    id: 90_002,
    login: "no-email",
    email: null,
    emails: [],
  });

  assert.equal(landed.searchParams.get("error"), GITHUB_EMAIL_UNVERIFIED_ERROR);
  assert.equal(await sessionUserId(config, jar), null);
  assert.equal(await store.accountCount(), 0);
  assert.equal(await store.userCount(), 0);
});

void test(name("a failed /user/emails call reads as no verified email, not an error"), async () => {
  await store.seedUser(EXISTING_EMAIL);
  const config = eggheadConfig();
  const jar = new CookieJar();

  const { landed } = await signInWithGithub(config, jar, { ...verifiedOwner, emailsStatus: 403 });

  assert.equal(landed.searchParams.get("error"), GITHUB_EMAIL_UNVERIFIED_ERROR);
  assert.deepEqual(authErrors, []);
  assert.equal(await store.accountCount(), 0);
});

void test(
  name("a linked GitHub id still signs in when GitHub reports no verified email"),
  async () => {
    const migrated = await store.seedUser("old-address@example.test");
    await store.seedAccount(migrated, "github", "4243");
    const config = eggheadConfig();
    const jar = new CookieJar();

    const { landed } = await signInWithGithub(config, jar, {
      id: 4_243,
      login: "linked-no-email",
      email: null,
      emails: [],
    });

    assert.equal(landed.pathname, "/profile");
    assert.equal(await sessionUserId(config, jar), migrated);
  },
);

void test(name("the verify-email message renders on /login"), () => {
  const html = renderToStaticMarkup(
    createElement(LoginErrorAlert, { error: GITHUB_EMAIL_UNVERIFIED_ERROR }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Verify your email on GitHub/);
  assert.match(html, /sign in with an email link/);
  assert.equal(renderToStaticMarkup(createElement(LoginErrorAlert, { error: undefined })), "");
});

void test(name("a migrated GitHub user signs in by GitHub user id, not by email"), async () => {
  const migrated = await store.seedUser("old-address@example.test");
  await store.seedAccount(migrated, "github", "4242");
  const config = eggheadConfig();
  const jar = new CookieJar();

  const { landed } = await signInWithGithub(config, jar, {
    id: 4_242,
    login: "migrated-user",
    email: "new-address@example.test",
    emails: [
      { email: "new-address@example.test", primary: true, verified: true, visibility: "public" },
    ],
  });

  assert.equal(landed.pathname, "/profile");
  assert.equal(await sessionUserId(config, jar), migrated);
  assert.equal(await store.userCount(), 1);
});

void test(name("a new GitHub user gets a new account"), async () => {
  const existing = await store.seedUser(EXISTING_EMAIL);
  const config = eggheadConfig();
  const jar = new CookieJar();

  const { landed } = await signInWithGithub(config, jar, {
    id: 7_007,
    login: "brand-new",
    email: null,
    emails: [
      { email: "stale@example.test", primary: false, verified: false, visibility: "private" },
      { email: "Brand-New@Example.test", primary: true, verified: true, visibility: "private" },
    ],
  });

  const userId = await sessionUserId(config, jar);
  assert.equal(landed.pathname, "/profile");
  assert.ok(userId);
  assert.notEqual(userId, existing);
  assert.equal(await store.userEmail(userId), "brand-new@example.test");
  assert.equal(await githubOwner(7_007), userId);
  assert.equal(await store.accountToken("github", "7007"), "gho_test_token");
});

void test(name("magic link sign-in still works for an existing user"), async () => {
  const existing = await store.seedUser(EXISTING_EMAIL);
  const sentLinks: string[] = [];
  const config = eggheadConfig(sentLinks);
  const jar = new CookieJar();

  const callback = await signInWithMagicLink(config, jar, EXISTING_EMAIL, sentLinks);

  assert.equal(new URL(callback.headers.get("location") ?? "", BASE_URL).pathname, "/profile");
  assert.equal(await sessionUserId(config, jar), existing);
});

void test(
  name("a GitHub id already owned by one user cannot be connected to another"),
  async () => {
    const firstOwner = await store.seedUser("first-owner@example.test");
    const secondUser = await store.seedUser("second-user@example.test");
    await store.seedAccount(firstOwner, "github", "3333");
    const sentLinks: string[] = [];
    const config = eggheadConfig(sentLinks);
    const jar = new CookieJar();

    await signInWithMagicLink(config, jar, "second-user@example.test", sentLinks);
    const { landed } = await signInWithGithub(config, jar, {
      id: 3_333,
      login: "shared-uid",
      email: "second-user@example.test",
      emails: [
        { email: "second-user@example.test", primary: true, verified: true, visibility: "public" },
      ],
    });

    assert.equal(landed.searchParams.get("error"), "OAuthAccountNotLinked");
    assert.equal(await githubOwner(3_333), firstOwner);
    assert.equal(await sessionUserId(config, jar), secondUser);
  },
);

void test(name("the Account table refuses a second owner for one GitHub id"), async () => {
  const firstOwner = await store.seedUser("first-owner@example.test");
  const secondUser = await store.seedUser("second-user@example.test");
  const link = async (userId: string) => {
    if (!store.adapter.linkAccount) throw new Error("Adapter cannot link accounts");
    await store.adapter.linkAccount({
      userId,
      type: "oauth",
      provider: "github",
      providerAccountId: "8888",
    });
  };

  await link(firstOwner);
  await assert.rejects(() => link(secondUser), /Duplicate entry/);
  assert.equal(await githubOwner(8_888), firstOwner);
  assert.equal(await store.accountCount(), 1);
});

/**
 * sec-20261214-057: `utf8mb4_0900_ai_ci` folds accents, `ß` and full-width
 * letters, so each of these equals an existing user's address in SQL.
 */
const LOOK_ALIKES: readonly (readonly [label: string, owner: string, lookAlike: string])[] = [
  ["accented local part", EXISTING_EMAIL, "existíng@example.test"],
  ["accented (IDN) domain", EXISTING_EMAIL, "existing@exämple.test"],
  ["ß for ss", "strasse@example.test", "straße@example.test"],
  [
    "full-width letters",
    EXISTING_EMAIL,
    "\uff45\uff58\uff49\uff53\uff54\uff49\uff4e\uff47@example.test",
  ],
];

async function requestMagicLink(config: TestAuthConfig, email: string) {
  const jar = new CookieJar();
  const token = await csrfToken(config, jar);
  const response = await authRequest(config, jar, "/signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ csrfToken: token, email, callbackUrl: `${BASE_URL}/profile` }),
  });
  return { status: response.status, location: response.headers.get("location"), jar };
}

/**
 * The `auth.signin_email_refused` lines written during a test. Each must be
 * exactly `{ event, reason, stage }`: no address, hash or user id.
 */
function captureRefusals(t: TestContext) {
  const warn = t.mock.method(console, "warn", () => undefined);
  return () =>
    warn.mock.calls
      .map((call): unknown => call.arguments[0])
      .filter((line): line is string => typeof line === "string")
      .map((line): unknown => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          Reflect.get(entry, "event") === "auth.signin_email_refused",
      );
}

const refusalLine = (stage: string) => ({
  event: "auth.signin_email_refused",
  reason: "not_printable_ascii",
  stage,
});

for (const [label, owner, lookAlike] of LOOK_ALIKES) {
  void test(name(`a throwing logger changes no outcome for a look-alike (${label})`), async (t) => {
    const warn = t.mock.method(console, "warn", () => {
      throw new Error("synthetic logger failure");
    });
    const ownerId = await store.seedUser(owner);
    const sentLinks: string[] = [];
    const config = eggheadConfig(sentLinks);

    // Request: the same Location and status as the owner's real request.
    const real = await requestMagicLink(config, owner);
    sentLinks.length = 0;
    const refused = await requestMagicLink(config, lookAlike);
    assert.equal(refused.location, real.location);
    assert.equal(refused.status, real.status);
    assert.deepEqual(sentLinks, []);
    assert.deepEqual(await store.tokenIdentifiers(), [owner]);

    // Callback: a real token for the look-alike is still refused, as before.
    const linkToken = "throwing-logger-link-token";
    await store.seedToken(
      lookAlike,
      createHash("sha256").update(`${linkToken}${SECRET}`).digest("hex"),
      new Date(Date.now() + 60_000),
    );
    const jar = new CookieJar();
    const params = new URLSearchParams({
      callbackUrl: `${BASE_URL}/profile`,
      token: linkToken,
      email: lookAlike,
    });
    const callback = await authRequest(config, jar, `/callback/postmark?${params}`);
    // The shipped adapter's token wrapper refuses first (Verification); an
    // adapter without it reaches the signIn callback (AccessDenied).
    assert.equal(
      new URL(callback.headers.get("location") ?? "", BASE_URL).searchParams.get("error"),
      store.name === "mysql" ? "Verification" : "AccessDenied",
    );
    assert.equal(await sessionUserId(config, jar), null);
    assert.deepEqual(
      await store.tokenIdentifiers(),
      store.name === "mysql" ? [lookAlike, owner].toSorted() : [owner],
    );

    // GitHub: still the unverified-email answer, and no link.
    const githubJar = new CookieJar();
    const { landed } = await signInWithGithub(config, githubJar, {
      id: 90_200,
      login: "throwaway-throwing-logger",
      email: lookAlike,
      emails: [{ email: lookAlike, primary: true, verified: true, visibility: "public" }],
    });
    assert.equal(landed.searchParams.get("error"), GITHUB_EMAIL_UNVERIFIED_ERROR);
    assert.equal(await githubOwner(90_200), null);
    assert.notEqual(await sessionUserId(config, githubJar), ownerId);
    assert.equal(await store.userCount(), 1);

    // The logger really was called, and threw, once at each stage.
    const stages = warn.mock.calls
      .map((call): unknown => call.arguments[0])
      .filter((line): line is string => typeof line === "string")
      .filter((line) => line.includes('"auth.signin_email_refused"'))
      .map((line) => String(Reflect.get(Object(JSON.parse(line)), "stage")));
    assert.deepEqual(stages, ["request", "callback", "github"]);
  });
}

for (const [label, owner, lookAlike] of LOOK_ALIKES) {
  void test(
    name(
      `a look-alike email (${label}) gets the normal check-your-email answer, and no link or session`,
    ),
    async (t) => {
      const refusals = captureRefusals(t);
      await store.seedUser(owner);
      const sentLinks: string[] = [];
      const config = eggheadConfig(sentLinks);

      // The answer to any ordinary request, for an address nobody has, and to
      // the owner's own real request, which does get a link.
      const ordinary = await requestMagicLink(config, "nobody@example.test");
      const real = await requestMagicLink(config, owner);
      assert.equal(sentLinks.length, 2);
      sentLinks.length = 0;
      assert.deepEqual(refusals(), []);

      const refused = await requestMagicLink(config, lookAlike);
      // Byte for byte: uniformity holds only while no custom `redirect`
      // callback rewrites one answer and not the other.
      assert.equal(refused.location, real.location);
      assert.equal(refused.location, ordinary.location);
      assert.equal(refused.status, real.status);
      assert.match(
        refused.location ?? "",
        /\/api\/auth\/verify-request\?provider=postmark&type=email$/,
      );
      assert.deepEqual(sentLinks, []);
      // Only the two ordinary requests stored tokens; none for the look-alike.
      assert.deepEqual(await store.tokenIdentifiers(), ["nobody@example.test", owner].toSorted());
      assert.equal(await sessionUserId(config, refused.jar), null);
      assert.equal(await store.userCount(), 1);
      assert.deepEqual(refusals(), [refusalLine("request")]);
    },
  );

  void test(name(`a sign-in link for a look-alike email (${label}) is refused`), async (t) => {
    const refusals = captureRefusals(t);
    await store.seedUser(owner);
    // A real, unexpired token for the look-alike, as a pre-deploy request left
    // it, so the refusal is the new check and not a missing token.
    const linkToken = "pre-deploy-look-alike-link-token";
    await store.seedToken(
      lookAlike,
      createHash("sha256").update(`${linkToken}${SECRET}`).digest("hex"),
      new Date(Date.now() + 60_000),
    );
    const config = eggheadConfig();
    const jar = new CookieJar();
    const params = new URLSearchParams({
      callbackUrl: `${BASE_URL}/profile`,
      token: linkToken,
      email: lookAlike,
    });
    const callback = await authRequest(config, jar, `/callback/postmark?${params}`);
    assert.match(callback.headers.get("location") ?? "", /\/login\?error=/);
    assert.equal(await sessionUserId(config, jar), null);
    assert.equal(await store.userCount(), 1);
    if (store.name === "mysql") {
      // The shipped adapter's exact-token wrapper refuses before consuming.
      assert.deepEqual(await store.tokenIdentifiers(), [lookAlike]);
    } else {
      // The in-memory adapter has no wrapper: it hands Auth.js the valid
      // token, so the signIn callback's ASCII refusal is what stops this.
      assert.deepEqual(await store.tokenIdentifiers(), []);
    }
    // One line either way: from the token wrapper on MySQL, from the signIn
    // callback in memory.
    assert.deepEqual(refusals(), [refusalLine("callback")]);
  });

  void test(
    name(`a GitHub-verified look-alike email (${label}) never links to the owner`),
    async (t) => {
      const refusals = captureRefusals(t);
      const ownerId = await store.seedUser(owner);
      const config = eggheadConfig();
      const jar = new CookieJar();
      const { landed } = await signInWithGithub(config, jar, {
        id: 90_100,
        login: "throwaway-look-alike",
        email: lookAlike,
        emails: [{ email: lookAlike, primary: true, verified: true, visibility: "public" }],
      });
      assert.equal(landed.searchParams.get("error"), GITHUB_EMAIL_UNVERIFIED_ERROR);
      assert.equal(await githubOwner(90_100), null);
      assert.notEqual(await sessionUserId(config, jar), ownerId);
      assert.equal(await store.accountCount(), 0);
      assert.equal(await store.userCount(), 1);
      assert.deepEqual(refusals(), [refusalLine("github")]);
    },
  );
}

/** The existing user's address with its first letter typed full-width. */
const FULL_WIDTH = EXISTING_EMAIL.replace("e", "\uff45");
/** What Auth.js does by itself: the full-width letter becomes the plain one. */
const foldingNormalizer = (email: string) => email.normalize("NFKC").toLowerCase().trim();

/** No token and no mail for `typed`, while the plain address still gets both. */
async function assertRefusedAtRequest(config: TestAuthConfig, sentLinks: string[], typed: string) {
  await requestMagicLink(config, typed);
  assert.deepEqual(sentLinks, []);
  assert.deepEqual(await store.tokenIdentifiers(), []);
  await requestMagicLink(config, EXISTING_EMAIL);
  assert.equal(sentLinks.length, 1);
  assert.deepEqual(await store.tokenIdentifiers(), [EXISTING_EMAIL]);
}

for (const [label, typed] of [
  ["a full-width letter", FULL_WIDTH],
  ["a full-width @ in the local part", "existing\uff20other@example.test"],
  ["a full-width @ in the domain", "existing@example.test\uff20other.test"],
  ["a full-width @ and no plain one", "existing\uff20example.test"],
  ["two @", "existing@example.test@other.test"],
  ["a quote", '"existing"@example.test'],
  ["a list with a comma", "existing@example.test,other@example.test"],
  ["a control character", "existing\u0000@example.test"],
] as const) {
  void test(name(`an address with ${label} gets no token and no mail`), async (t) => {
    captureRefusals(t);
    await store.seedUser(EXISTING_EMAIL);
    const sentLinks: string[] = [];
    await assertRefusedAtRequest(eggheadConfig(sentLinks), sentLinks, typed);
  });
}

for (const [label, shape] of [
  ["given as a function", (provider) => () => provider],
  [
    "with its own normalizer in `options`",
    (provider) => ({
      ...provider,
      options: { ...provider.options, normalizeIdentifier: foldingNormalizer },
    }),
  ],
  [
    "with its own normalizer next to `options`",
    (provider) => ({ ...provider, normalizeIdentifier: foldingNormalizer }),
  ],
  [
    "with an empty normalizer",
    (provider) => {
      const emptied = { ...provider };
      Reflect.set(emptied, "normalizeIdentifier", undefined);
      return emptied;
    },
  ],
  [
    "given as a function, with its own normalizer in both places",
    (provider) => () => ({
      ...provider,
      normalizeIdentifier: foldingNormalizer,
      options: { ...provider.options, normalizeIdentifier: foldingNormalizer },
    }),
  ],
] as const satisfies readonly (readonly [
  string,
  (provider: ReturnType<typeof recordingPostmark>) => NextAuthConfig["providers"][number],
])[]) {
  void test(
    name(`an email provider ${label} still sees a full-width address as typed`),
    async (t) => {
      const refusals = captureRefusals(t);
      await store.seedUser(EXISTING_EMAIL);
      const sentLinks: string[] = [];
      const config = eggheadConfig(sentLinks, shape(recordingPostmark(sentLinks)));
      await assertRefusedAtRequest(config, sentLinks, FULL_WIDTH);
      assert.deepEqual(refusals(), [refusalLine("request")]);
    },
  );
}

void test(name("a token stored for a look-alike never answers for the plain address"), async () => {
  // A link issued for a look-alike before this change. On MySQL the token row
  // matches the plain address accent-insensitively; only an exact match counts.
  await store.seedUser(EXISTING_EMAIL);
  const { adapter } = store;
  if (!adapter.useVerificationToken) throw new Error("token storage missing");
  const expires = new Date(Date.now() + 60_000);
  await store.seedToken("existíng@example.test", "pre-deploy-token-hash", expires);
  assert.equal(
    await adapter.useVerificationToken({
      identifier: EXISTING_EMAIL,
      token: "pre-deploy-token-hash",
    }),
    null,
  );
  // The mismatched lookup consumed nothing.
  assert.deepEqual(await store.tokenIdentifiers(), ["existíng@example.test"]);
  // The exact pair still answers.
  await store.seedToken(EXISTING_EMAIL, "exact-token-hash", expires);
  const exact = await adapter.useVerificationToken({
    identifier: EXISTING_EMAIL,
    token: "exact-token-hash",
  });
  assert.equal(exact?.identifier, EXISTING_EMAIL);
});

/** Store a valid link token for `email` and return the link's own token. */
async function seedLink(email: string, createdAt: Date) {
  const linkToken = `link-${createdAt.getTime()}`;
  await store.seedToken(
    email,
    createHash("sha256").update(`${linkToken}${SECRET}`).digest("hex"),
    new Date(Date.now() + 3_600_000),
    createdAt,
  );
  return linkToken;
}

async function redeemLink(config: TestAuthConfig, email: string, linkToken: string) {
  const jar = new CookieJar();
  const params = new URLSearchParams({
    callbackUrl: `${BASE_URL}/profile`,
    token: linkToken,
    email,
  });
  await authRequest(config, jar, `/callback/postmark?${params}`);
  return sessionUserId(config, jar);
}

void test(
  name("a valid link redeemed twice after the repeat-click window signs in once"),
  async () => {
    const ownerId = await store.seedUser(EXISTING_EMAIL);
    const config = eggheadConfig();
    const linkToken = await seedLink(EXISTING_EMAIL, new Date(Date.now() - 600_000));
    assert.equal(await redeemLink(config, EXISTING_EMAIL, linkToken), ownerId);
    assert.equal(await redeemLink(config, EXISTING_EMAIL, linkToken), null);
    assert.deepEqual(await store.tokenIdentifiers(), []);
  },
);

void test(
  name("a valid link clicked twice inside 90 seconds signs in both times, as on main"),
  // CourseBuilder keeps a fresh token for repeat clicks; only MySQL has the
  // shipped adapter's window.
  { skip: store.name !== "mysql" && "the in-memory adapter has no repeat-click window" },
  async () => {
    const ownerId = await store.seedUser(EXISTING_EMAIL);
    const config = eggheadConfig();
    const linkToken = await seedLink(EXISTING_EMAIL, new Date());
    assert.equal(await redeemLink(config, EXISTING_EMAIL, linkToken), ownerId);
    assert.equal(await redeemLink(config, EXISTING_EMAIL, linkToken), ownerId);
    assert.deepEqual(await store.tokenIdentifiers(), [EXISTING_EMAIL]);
  },
);

void test(name("a plain ASCII email still signs its owner in by magic link"), async () => {
  const ownerId = await store.seedUser(EXISTING_EMAIL);
  const sentLinks: string[] = [];
  const config = eggheadConfig(sentLinks);
  const jar = new CookieJar();
  await signInWithMagicLink(config, jar, "  Existing@Example.test ", sentLinks);
  assert.equal(sentLinks.length, 1);
  assert.equal(await sessionUserId(config, jar), ownerId);
});

void test("selectVerifiedGithubEmail only returns verified addresses, trimmed and lowercased", () => {
  const emails: GitHubEmail[] = [
    {
      email: "primary-unverified@example.test",
      primary: true,
      verified: false,
      visibility: "private",
    },
    { email: " Public@Example.test ", primary: false, verified: true, visibility: "public" },
  ];

  assert.equal(selectVerifiedGithubEmail("public@example.test", emails), "public@example.test");
  assert.equal(selectVerifiedGithubEmail(null, emails), null);
  assert.equal(selectVerifiedGithubEmail("primary-unverified@example.test", emails), null);
  assert.equal(
    selectVerifiedGithubEmail(null, [
      { email: "OK@Example.test", primary: true, verified: true, visibility: "private" },
    ]),
    "ok@example.test",
  );
  // A verified look-alike is never picked, even as the primary address.
  assert.equal(
    selectVerifiedGithubEmail(null, [
      { email: "existing@ex\u00e4mple.test", primary: true, verified: true, visibility: "private" },
    ]),
    null,
  );
});
