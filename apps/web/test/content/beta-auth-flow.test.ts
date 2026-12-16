import { Auth } from "@auth/core";
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import type { Adapter } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";
import type { SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemoryAuthStore } from "../auth/auth-store";

const boundary = vi.hoisted(() => ({
  adapter: vi.fn<() => Adapter>(),
  suppression: vi.fn<(hmac: string) => Promise<Array<{ hmac: string }>>>(async () => []),
  progressImport: vi.fn(),
}));
vi.mock("../../src/db/adapter", () => ({
  getCourseBuilderAdapter: () => boundary.adapter(),
  getAuthCourseBuilderAdapter: () => ({
    ...boundary.adapter(),
    findOrCreateUser: async (email: string) => {
      const adapter = boundary.adapter();
      if (!adapter.getUserByEmail || !adapter.createUser)
        throw new Error("Incomplete test storage");
      const existing = await adapter.getUserByEmail(email);
      if (existing) return { user: existing, isNewUser: false };
      return {
        user: await adapter.createUser({ id: "synthetic", email, emailVerified: null, name: null }),
        isNewUser: true,
      };
    },
  }),
  getEggheadDatabase: () => ({
    select: () => ({
      from: () => ({
        where: (predicate: SQL | undefined) => {
          if (!predicate) throw new Error("Missing synthetic suppression predicate");
          const query = new MySqlDialect().sqlToQuery(predicate);
          return { limit: () => boundary.suppression(z.string().parse(query.params[0])) };
        },
      }),
    }),
  }),
}));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  claimAnonymousLessonCompletions: boundary.progressImport,
}));

const BASE = "https://auth-enabled.example.test";
const EMAIL = "member@example.test";
const KEY = "synthetic-erasure-key";
const erasedHashes = new Set<string>();
let githubEmail = EMAIL;
let githubVerified = true;
let accountLinks = 0;
let sessionRevokes = 0;
let sessionUpdates = 0;
let tokenWrites = 0;
let store = createMemoryAuthStore();
const delivered: string[] = [];
const updateKeys: string[][] = [];
const mail = vi.fn<typeof fetch>(async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === "https://github.com/login/oauth/access_token")
    return Response.json({
      access_token: "synthetic-github-access",
      token_type: "bearer",
      scope: "read:user user:email",
    });
  if (url === "https://api.github.com/user")
    return Response.json({
      id: 42000001,
      login: "synthetic-github",
      email: githubEmail,
      name: null,
      avatar_url: "https://avatars.example.test/synthetic.png",
    });
  if (url === "https://api.github.com/user/emails")
    return Response.json([
      { email: githubEmail, primary: true, verified: githubVerified, visibility: "private" },
    ]);
  if (url !== "https://api.postmarkapp.com/email" || typeof init?.body !== "string")
    throw new Error("Unexpected test transport");
  delivered.push(z.object({ TextBody: z.string() }).parse(JSON.parse(init.body)).TextBody);
  return new Response(null, { status: 200 });
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  store = createMemoryAuthStore();
  const update = store.adapter.updateUser?.bind(store.adapter);
  if (!update) throw new Error("Missing test user adapter");
  store.adapter.updateUser = async (user) => {
    updateKeys.push(Object.keys(user));
    return update(user);
  };
  const link = store.adapter.linkAccount?.bind(store.adapter);
  const revoke = store.adapter.deleteSession?.bind(store.adapter);
  const refresh = store.adapter.updateSession?.bind(store.adapter);
  const persistToken = store.adapter.createVerificationToken?.bind(store.adapter);
  if (!link || !revoke || !refresh || !persistToken)
    throw new Error("Missing synthetic account/session adapter");
  store.adapter.linkAccount = async (account) => {
    accountLinks++;
    await link(account);
  };
  store.adapter.deleteSession = async (token) => {
    sessionRevokes++;
    await revoke(token);
  };
  store.adapter.updateSession = async (session) => {
    sessionUpdates++;
    return refresh(session);
  };
  store.adapter.createVerificationToken = async (token) => {
    tokenWrites++;
    return persistToken(token);
  };
  accountLinks = 0;
  sessionRevokes = 0;
  sessionUpdates = 0;
  tokenWrites = 0;
  githubEmail = EMAIL;
  githubVerified = true;
  boundary.adapter.mockReturnValue(store.adapter);
  erasedHashes.clear();
  boundary.suppression.mockImplementation(async (hmac) =>
    erasedHashes.has(hmac) ? [{ hmac }] : [],
  );
  delivered.length = 0;
  updateKeys.length = 0;
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
  vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", undefined);
  vi.stubEnv("AUTH_SECRET", "synthetic-auth-secret");
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubEnv("POSTMARK_API_KEY", "synthetic-postmark");
  vi.stubEnv("POSTMARK_FROM_EMAIL", "signin@example.test");
  vi.stubEnv("CREATE_USER_ON_LOGIN", undefined);
  vi.stubEnv("GITHUB_CLIENT_ID", "synthetic-github");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "synthetic-github-secret");
  vi.stubGlobal("fetch", mail);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function config(): Promise<NextAuthConfig> {
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  return { ...authConfig, basePath: "/api/auth", logger: { error: () => {} } };
}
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
        const [key = "", raw = ""] = attribute.split("=");
        return (
          (key.trim().toLowerCase() === "max-age" && Number(raw) <= 0) ||
          (key.trim().toLowerCase() === "expires" && Date.parse(raw) <= Date.now())
        );
      });
      if (expired || !value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}
async function request(jar: CookieJar, path: string, body?: URLSearchParams) {
  const headers = new Headers({ cookie: jar.header() });
  if (body) headers.set("content-type", "application/x-www-form-urlencoded");
  const response = await Auth(
    new Request(`${BASE}/api/auth${path}`, {
      method: body ? "POST" : "GET",
      headers,
      ...(body ? { body } : {}),
    }),
    await config(),
  );
  jar.absorb(response);
  return response;
}
async function csrf(jar: CookieJar) {
  return z.object({ csrfToken: z.string() }).parse(await (await request(jar, "/csrf")).json())
    .csrfToken;
}
async function start(email = EMAIL) {
  const jar = new CookieJar();
  return request(
    jar,
    "/signin/postmark",
    new URLSearchParams({ csrfToken: await csrf(jar), email, callbackUrl: BASE }),
  );
}
async function githubSignIn() {
  const jar = new CookieJar();
  const begin = await request(
    jar,
    "/signin/github",
    new URLSearchParams({ csrfToken: await csrf(jar), callbackUrl: BASE }),
  );
  const authorize = new URL(begin.headers.get("location") ?? "");
  expect(authorize.origin).toBe("https://github.com");
  const params = new URLSearchParams({ code: "synthetic-oauth-code" });
  const state = authorize.searchParams.get("state");
  if (state) params.set("state", state);
  const callback = await request(jar, `/callback/github?${params}`);
  return { jar, callback };
}
function deliveredLink() {
  const link = delivered[0]?.match(
    /https:\/\/auth-enabled\.example\.test\/api\/auth\/callback\/postmark\?[^\s)>]+/,
  )?.[0];
  if (!link) throw new Error("Expected one synthetic sign-in link");
  return link;
}

it.each([true])(
  "real Auth.js magic-link callbacks create a session for an existing user: %s",
  async (existing) => {
    if (existing) await store.seedUser(EMAIL);
    const begin = await start();
    expect(begin.status).toBe(302);
    expect(delivered).toHaveLength(1);
    expect(await store.userCount()).toBe(1);
    const callback = await Auth(new Request(deliveredLink()), await config());
    expect(callback.status).toBe(302);
    const cookies = callback.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    expect(cookies).toContain("session-token=");
    const session = await Auth(
      new Request(`${BASE}/api/auth/session`, { headers: { cookie: cookies } }),
      await config(),
    );
    expect(await session.json()).toMatchObject({ user: { id: "user_1", email: EMAIL } });
    expect(updateKeys.flat().every((key) => key === "id" || key === "emailVerified")).toBe(true);
    expect(boundary.progressImport).not.toHaveBeenCalled();
  },
);

it("a real failed sign-in logs no token, secret, credential URL or mailbox with the application logger", async () => {
  await store.seedUser(EMAIL);
  await start();
  const link = deliveredLink();
  const token = new URL(link).searchParams.get("token");
  if (!token) throw new Error("Missing synthetic callback token");
  const forbidden = [
    token,
    KEY,
    "synthetic-auth-secret",
    "synthetic-github-secret",
    "synthetic-github-access",
    "synthetic-postmark",
    "mysql://synthetic:password@example.test/db",
    EMAIL,
  ];
  store.adapter.useVerificationToken = async () => {
    throw new Error(forbidden.join(" "));
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  const response = await Auth(new Request(link), { ...authConfig, basePath: "/api/auth" });
  expect(response.status).toBe(302);
  expect(response.headers.getSetCookie().join("; ")).not.toContain("session-token=");
  expect(errors).toHaveBeenCalled();
  const logged = inspect(errors.mock.calls, { depth: 10 });
  for (const secret of forbidden) expect(logged).not.toContain(secret);
});

it("unknown magic-link requests deliver nothing and get the same check-email response", async () => {
  const unknown = await start("unknown@example.test");
  expect(delivered).toEqual([]);
  expect(tokenWrites).toBe(0);
  expect(await store.userCount()).toBe(0);
  await store.seedUser(EMAIL);
  const known = await start();
  expect(unknown.status).toBe(known.status);
  expect(unknown.headers.get("location")).toBe(known.headers.get("location"));
  expect(unknown.headers.get("location")).toContain("/verify-request?");
  expect(delivered).toHaveLength(1);
  expect(tokenWrites).toBe(1);
  expect(await store.userCount()).toBe(1);
});

it("an erased address receives no link and creates no user or session", async () => {
  erasedHashes.add(await suppressionHmac(EMAIL, KEY));
  const begin = await start();
  expect(begin.status).toBe(302);
  expect(mail).not.toHaveBeenCalled();
  expect(delivered).toHaveLength(0);
  expect(await store.userCount()).toBe(0);
  expect(begin.headers.getSetCookie().join("; ")).not.toContain("session-token=");
});

it("checks the real Ruby-keyed ledger before Auth.js can change Greek final sigma", async () => {
  const raw = "ΟΣ@example.test";
  const canonicalHmac = await suppressionHmac(raw, KEY);
  erasedHashes.add(canonicalHmac);
  await start(raw);
  expect(delivered).toHaveLength(0);
  expect(await store.userCount()).toBe(0);
  expect(boundary.suppression.mock.calls.some(([hmac]) => hmac === canonicalHmac)).toBe(true);
});

it("missing HMAC configuration fails closed in the real provider flow", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  await start();
  expect(mail).not.toHaveBeenCalled();
  expect(await store.userCount()).toBe(0);
  expect(boundary.suppression).not.toHaveBeenCalled();
});

it("a tombstone created after issuance prevents callback redemption and does not lift it", async () => {
  await store.seedUser(EMAIL);
  await start();
  const link = deliveredLink();
  erasedHashes.add(await suppressionHmac(EMAIL, KEY));
  const callback = await Auth(new Request(link), await config());
  expect(callback.headers.getSetCookie().join("; ")).not.toContain("session-token=");
  expect(await store.userCount()).toBe(1);
  expect(updateKeys).toEqual([]);
  expect(boundary.progressImport).not.toHaveBeenCalled();
});

for (const registrationFlag of [undefined, "true"]) {
  it(`real OAuth accepts a non-erased verified identity with registration flag ${registrationFlag}`, async () => {
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", registrationFlag);
    await store.seedUser(EMAIL);
    const { jar } = await githubSignIn();
    expect(await (await request(jar, "/session")).json()).toMatchObject({
      user: { id: "user_1", email: EMAIL },
    });
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(1);
    expect(accountLinks).toBe(1);
    expect(delivered).toEqual([]);
    expect(boundary.progressImport).not.toHaveBeenCalled();
  });

  it(`real OAuth refuses an erased source before create/link with registration flag ${registrationFlag}`, async () => {
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", registrationFlag);
    erasedHashes.add(await suppressionHmac(EMAIL, KEY));
    const { jar } = await githubSignIn();
    expect(await (await request(jar, "/session")).json()).toBeNull();
    expect(await store.userCount()).toBe(0);
    expect(await store.accountCount()).toBe(0);
    expect(accountLinks).toBe(0);
    expect(delivered).toEqual([]);
  });

  it(`real OAuth checks the collation-resolved erased target with registration flag ${registrationFlag}`, async () => {
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", registrationFlag);
    await store.seedUser(EMAIL);
    githubEmail = "membér@example.test";
    const lookup = store.adapter.getUserByEmail?.bind(store.adapter);
    if (!lookup) throw new Error("Missing synthetic email lookup");
    store.adapter.getUserByEmail = (email) => lookup(email === githubEmail ? EMAIL : email);
    const targetHmac = await suppressionHmac(EMAIL, KEY);
    const sourceHmac = await suppressionHmac(githubEmail, KEY);
    erasedHashes.add(targetHmac);
    const { jar } = await githubSignIn();
    expect(await (await request(jar, "/session")).json()).toBeNull();
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
    expect(accountLinks).toBe(0);
    // sec-20261214-057: a non-ASCII GitHub email is never a usable identity,
    // so it is refused before any lookup or ledger read for either address.
    expect(boundary.suppression.mock.calls.some(([hmac]) => hmac === sourceHmac)).toBe(false);
    expect(boundary.suppression.mock.calls.some(([hmac]) => hmac === targetHmac)).toBe(false);
  });

  it(`retained erased sessions resolve null without a revoke with registration flag ${registrationFlag}`, async () => {
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", registrationFlag);
    await store.seedUser(EMAIL);
    const { jar } = await githubSignIn();
    const token = jar.header().match(/(?:^|;\s*)(?:__Secure-)?authjs\.session-token=([^;]+)/)?.[1];
    if (!token) throw new Error("Missing synthetic session");
    erasedHashes.add(await suppressionHmac(EMAIL, KEY));
    expect(await (await request(jar, "/session")).json()).toBeNull();
    expect(await store.adapter.getSessionAndUser?.(token)).not.toBeNull();
    expect(sessionRevokes).toBe(0);
    expect(sessionUpdates).toBe(0);
    expect(updateKeys).toEqual([]);
  });
}

async function collationTarget(alias: string) {
  await store.seedUser(EMAIL);
  const lookup = store.adapter.getUserByEmail?.bind(store.adapter);
  if (!lookup) throw new Error("Missing synthetic email lookup");
  store.adapter.getUserByEmail = (email) => lookup(email === alias ? EMAIL : email);
}

for (const alias of ["membér@example.test", "member@exámple.test"]) {
  it(`OAuth refuses a different non-erased mailbox from a collation-only match: ${alias}`, async () => {
    await collationTarget(alias);
    githubEmail = alias;
    const { jar } = await githubSignIn();
    expect(await (await request(jar, "/session")).json()).toBeNull();
    expect(accountLinks).toBe(0);
    expect(await store.userCount()).toBe(1);
  });

  it(`magic-link issuance refuses a collation-only mailbox match: ${alias}`, async () => {
    await collationTarget(alias);
    await start(alias);
    expect(delivered).toEqual([]);
    expect(await store.userCount()).toBe(1);
    expect(updateKeys).toEqual([]);
  });

  it(`magic-link redemption refuses an existing token bound to a collation-only mailbox: ${alias}`, async () => {
    await collationTarget(alias);
    const token = "synthetic-previously-issued-token";
    const persist = store.adapter.createVerificationToken?.bind(store.adapter);
    if (!persist) throw new Error("Missing synthetic token store");
    await persist({
      identifier: alias,
      token: createHash("sha256").update(`${token}synthetic-auth-secret`).digest("hex"),
      expires: new Date("2030-01-01"),
    });
    const params = new URLSearchParams({ token, email: alias, callbackUrl: BASE });
    const jar = new CookieJar();
    await request(jar, `/callback/postmark?${params}`);
    expect(await (await request(jar, "/session")).json()).toBeNull();
    expect(await store.userCount()).toBe(1);
    expect(updateKeys).toEqual([]);
  });
}

it("keeps case and ASCII trimming compatible with the exact Ruby email binding", async () => {
  await store.seedUser(EMAIL);
  await start(" MEMBER@EXAMPLE.TEST ");
  const callback = await Auth(new Request(deliveredLink()), await config());
  const jar = new CookieJar();
  jar.absorb(callback);
  expect(await (await request(jar, "/session")).json()).toMatchObject({
    user: { id: "user_1", email: EMAIL },
  });
  expect(await store.userCount()).toBe(1);
});

it("a failed suppression lookup hides a retained session without writing or revoking it", async () => {
  await store.seedUser(EMAIL);
  const { jar } = await githubSignIn();
  boundary.suppression.mockRejectedValueOnce(new Error("Synthetic ledger unavailable"));
  expect(await (await request(jar, "/session")).json()).toBeNull();
  expect(sessionRevokes).toBe(0);
  expect(sessionUpdates).toBe(0);
  expect(updateKeys).toEqual([]);
});

it("real OAuth refuses a first-time identity without a linked account or exact-email user", async () => {
  const { jar } = await githubSignIn();
  expect(await (await request(jar, "/session")).json()).toBeNull();
  expect(await store.userCount()).toBe(0);
  expect(await store.accountCount()).toBe(0);
  expect(accountLinks).toBe(0);
});

it("an already-linked GitHub identity keeps signing in without creating a user", async () => {
  const id = await store.seedUser(EMAIL);
  await store.seedAccount(id, "github", "42000001");
  githubVerified = false;
  const { jar } = await githubSignIn();
  expect(await (await request(jar, "/session")).json()).toMatchObject({
    user: { id, email: EMAIL },
  });
  expect(await store.userCount()).toBe(1);
  expect(await store.accountCount()).toBe(1);
  expect(accountLinks).toBe(0);
});

it("a previously issued token cannot create an unknown user during redemption", async () => {
  const token = "synthetic-unknown-user-token";
  const persist = store.adapter.createVerificationToken?.bind(store.adapter);
  if (!persist) throw new Error("Missing synthetic token store");
  await persist({
    identifier: EMAIL,
    token: createHash("sha256").update(`${token}synthetic-auth-secret`).digest("hex"),
    expires: new Date("2030-01-01"),
  });
  const jar = new CookieJar();
  await request(
    jar,
    `/callback/postmark?${new URLSearchParams({ token, email: EMAIL, callbackUrl: BASE })}`,
  );
  expect(await (await request(jar, "/session")).json()).toBeNull();
  expect(await store.userCount()).toBe(0);
  expect(updateKeys).toEqual([]);
});

it("real OAuth refuses a Greek (non-ASCII) identity before checking the keyed ledger", async () => {
  githubEmail = "ΟΣ@example.test";
  const expected = await suppressionHmac(githubEmail, KEY);
  erasedHashes.add(expected);
  const { jar } = await githubSignIn();
  expect(await (await request(jar, "/session")).json()).toBeNull();
  expect(await store.userCount()).toBe(0);
  expect(accountLinks).toBe(0);
  // sec-20261214-057: refused as a sign-in identity, so the ledger is never read.
  expect(boundary.suppression.mock.calls.some(([hmac]) => hmac === expected)).toBe(false);
});

it("real OAuth still refuses a new identity without a verified GitHub email", async () => {
  githubVerified = false;
  const { jar } = await githubSignIn();
  expect(await (await request(jar, "/session")).json()).toBeNull();
  expect(await store.userCount()).toBe(0);
  expect(accountLinks).toBe(0);
});
