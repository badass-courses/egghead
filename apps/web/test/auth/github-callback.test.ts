import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";
import { Auth, customFetch } from "@auth/core";
import type { NextAuthConfig } from "next-auth";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { GET, POST } from "../../src/app/api/auth/[...nextauth]/route";
import { createAuthConfig } from "../../src/coursebuilder/auth-config-factory";
import { withValueFreeAuthLogger } from "../../src/coursebuilder/auth-logger";
import {
  GITHUB_CALL_TIMEOUT_MS,
  GITHUB_CALLBACK_TIMEOUT_MS,
  GITHUB_SIGN_IN_TIMED_OUT,
  githubFetch,
  isGithubCallback,
  withGithubCallbackDeadline,
} from "../../src/coursebuilder/github-callback";
import {
  createGithubProvider,
  type FindGithubMember,
} from "../../src/coursebuilder/github-provider";
import {
  admitGithubCallback,
  admitLoginOnlyRequest,
  GITHUB_MAX_HELD_CALLBACKS,
  LOGIN_ONLY_MAX_HELD_REQUESTS,
  LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED,
  LOGIN_ONLY_RESPONSE_FLOOR_MS,
} from "../../src/coursebuilder/login-only-response-floor";
import { createMemoryAuthStore } from "./auth-store";

// The real route, Auth.js and existing-member GitHub provider, for the limits
// and session handling. `server/auth` is replaced by the same Auth.js handler
// over an in-memory store, and GitHub is a fake `fetch`. The assembled app's own
// member rules are in `github-sign-in.test.ts`.
const platform = vi.hoisted(() => ({
  handler: (_request: Request): Promise<Response> => Promise.reject(new Error("No handler")),
  afterTasks: new Array<() => Promise<void> | void>(),
}));
vi.mock("../../src/server/auth", () => ({
  GET: (request: Request) => platform.handler(request),
  POST: (request: Request) => platform.handler(request),
}));
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));
vi.mock("next/server", async (importOriginal) => {
  const { AsyncLocalStorage: Native } = await import("node:async_hooks");
  vi.stubGlobal("AsyncLocalStorage", Native);
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    after: (task: () => Promise<void> | void) => platform.afterTasks.push(task),
  };
});

const BASE = "https://github-callback.example.test";
const GITHUB_ID = 42_000_001;
const EMAIL = "octo-member@example.test";
const CODE = "synthetic-private-code";
const ACCESS_TOKEN = "synthetic-private-access-token";
const SESSION = "__Secure-authjs.session-token";
const UNFINISHED = `${BASE}/login?error=OAuthCallbackError`;
const CALLS = ["token", "user", "emails"] as const;
type GithubCall = (typeof CALLS)[number];

const store = createMemoryAuthStore();
const logs: unknown[][] = [];
/** How long each GitHub endpoint takes, and which one never answers. */
const github = {
  delayMs: 0,
  hang: undefined as GithubCall | undefined,
  /** Called once the hanging request is in flight. */
  onHang: () => {},
  /** The endpoint that redirects to another site, which answers like GitHub. */
  redirects: undefined as GithubCall | undefined,
  emailsStatus: 200,
  calls: new Array<GithubCall>(),
  aborted: 0,
};

function githubResponse(call: GithubCall) {
  if (call === "token")
    return Response.json({ access_token: ACCESS_TOKEN, token_type: "bearer", scope: "" });
  if (call === "user")
    return Response.json({ id: GITHUB_ID, login: "octo", name: null, email: null, avatar_url: "" });
  return Response.json([{ email: EMAIL, primary: true, verified: true, visibility: "private" }], {
    status: github.emailsStatus,
  });
}

function githubCall(url: string): GithubCall {
  if (url === "https://github.com/login/oauth/access_token") return "token";
  if (url === "https://api.github.com/user") return "user";
  if (url === "https://api.github.com/user/emails?per_page=100") return "emails";
  throw new Error("Unexpected network");
}

const findMember: FindGithubMember = async ({ id, emails: [email] }) => {
  const account = { provider: "github", providerAccountId: id };
  const linked = await store.adapter.getUserByAccount?.(account);
  return (linked ?? (email ? await store.adapter.getUserByEmail?.(email) : null))?.email ?? null;
};

const config: NextAuthConfig = withValueFreeAuthLogger(
  {
    ...createAuthConfig({
      adapter: store.adapter,
      providers: [
        createGithubProvider({ clientId: "synthetic", clientSecret: "synthetic", findMember }),
      ],
      secret: "synthetic-github-callback-secret",
    }),
    basePath: "/api/auth",
  },
  { betaAuth: false, loginOnly: true },
);

beforeEach(async () => {
  await store.reset();
  logs.length = 0;
  platform.afterTasks.length = 0;
  waiting = 0;
  Object.assign(github, { delayMs: 0, hang: undefined, emailsStatus: 200, aborted: 0 });
  Object.assign(github, { onHang: () => {}, redirects: undefined });
  github.calls.length = 0;
  platform.handler = (request) => Auth(request, config);
  for (const [name, value] of Object.entries({
    EGGHEAD_RUNTIME: "production",
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    AUTH_URL: BASE,
    GITHUB_CLIENT_ID: "synthetic",
    GITHUB_CLIENT_SECRET: "synthetic",
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = githubCall(input instanceof Request ? input.url : String(input));
    github.calls.push(call);
    const signal = init?.signal;
    signal?.throwIfAborted();
    let answered = false;
    const answer = new Promise<void>((resolve, reject) => {
      signal?.addEventListener("abort", () => {
        if (!answered) github.aborted += 1;
        reject(signal.reason);
      });
      if (github.hang === call) {
        github.onHang();
        return;
      }
      if (github.delayMs) setTimeout(resolve, github.delayMs);
      else resolve();
    });
    await onClock(answer);
    answered = true;
    if (github.redirects === call) {
      if (init?.redirect === "error") throw new TypeError("fetch failed");
      if (init?.redirect === "manual") return new Response(null, { status: 302 });
    }
    return githubResponse(call);
  });
  for (const method of ["error", "warn", "info", "log", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function flushAfter() {
  await Promise.all(platform.afterTasks.splice(0).map(async (task) => task()));
}

type Jar = Map<string, string>;
const cookieHeader = (jar: Jar) => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
function absorb(jar: Jar, response: Response) {
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    const value = pair.slice(index + 1);
    if (value) jar.set(pair.slice(0, index), value);
    else jar.delete(pair.slice(0, index));
  }
}

/** Start at the real sign-in endpoint, and return GitHub's authorize URL. */
async function authorize(jar: Jar) {
  const send = async (path: string, body?: URLSearchParams) => {
    const response = await Auth(
      new Request(`${BASE}/api/auth/${path}`, {
        method: body ? "POST" : "GET",
        headers: { cookie: cookieHeader(jar) },
        ...(body ? { body } : {}),
      }),
      config,
    );
    absorb(jar, response);
    return response;
  };
  const csrf: unknown = await (await send("csrf")).json();
  const csrfToken = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof csrfToken !== "string") throw new Error("Missing CSRF token");
  const start = await send(
    "signin/github",
    new URLSearchParams({ csrfToken, callbackUrl: `${BASE}/profile` }),
  );
  return new URL(start.headers.get("location") ?? "");
}

function route(jar: Jar, path: string) {
  return GET(new NextRequest(`${BASE}${path}`, { headers: { cookie: cookieHeader(jar) } }));
}

async function callback(jar: Jar, path = "/api/auth/callback/github") {
  const state = (await authorize(jar)).searchParams.get("state") ?? "";
  return () => route(jar, `${path}?${new URLSearchParams({ code: CODE, state })}`);
}

/** Work that waits on the clock, so `timed` may move it. */
let waiting = 0;
async function onClock<T>(work: Promise<T>) {
  waiting += 1;
  try {
    return await work;
  } finally {
    waiting -= 1;
  }
}

const realSetTimeout = globalThis.setTimeout;
/**
 * Drive a request on a fake clock and report when it answered. Auth.js encrypts
 * for real in between, however long that takes on a busy machine, so the clock
 * moves only while GitHub is being waited for or the handler is done.
 */
async function timed(send: () => Promise<Response>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let handled = false;
  const handler = platform.handler;
  platform.handler = async (request) => {
    try {
      return await handler(request);
    } finally {
      handled = true;
    }
  };
  const startedAt = performance.now();
  let settled: { response: Response; elapsed: number } | undefined;
  const pending = send().then((response) => {
    settled = { response, elapsed: performance.now() - startedAt };
    return settled;
  });
  async function step(remaining: number): Promise<void> {
    if (settled || remaining <= 0) return;
    await new Promise((resolve) => realSetTimeout(resolve, 1));
    if (!handled && waiting === 0) return step(remaining);
    await vi.advanceTimersByTimeAsync(50);
    return step(remaining - 50);
  }
  await step(30_000);
  await pending;
  if (!settled) throw new Error("The callback never answered");
  return settled;
}

/** The next request's session, from every cookie the browser now holds. */
async function signedInAs(jar: Jar) {
  const request = new Request(`${BASE}/api/auth/session`, {
    headers: { cookie: cookieHeader(jar) },
  });
  const session: unknown = await (await Auth(request, config)).json();
  const user = session && typeof session === "object" ? Reflect.get(session, "user") : null;
  return user ? Reflect.get(user, "id") : null;
}

function assertPrivateLogs() {
  const output = inspect(logs, { depth: 8 });
  for (const value of [EMAIL, CODE, ACCESS_TOKEN, String(GITHUB_ID)])
    expect(output).not.toContain(value);
}

function freeSlots(admit: () => (() => Promise<void>) | null, limit: number) {
  const slots = Array.from({ length: limit + 1 }, admit).filter((slot) => slot !== null);
  return { count: slots.length, release: () => Promise.all(slots.map((slot) => slot())) };
}

it("asks GitHub for a state and a PKCE challenge, and signs in when both match", async () => {
  const id = await store.seedUser(EMAIL);
  const jar: Jar = new Map();
  const url = await authorize(jar);
  expect(url.searchParams.get("state")).toBeTruthy();
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const state = url.searchParams.get("state") ?? "";
  const response = await route(
    jar,
    `/api/auth/callback/github?${new URLSearchParams({ code: CODE, state })}`,
  );
  absorb(jar, response);
  expect(response.headers.get("location")).toBe(`${BASE}/profile`);
  expect(await signedInAs(jar)).toBe(id);
  assertPrivateLogs();
});

it.each(["wrong", "missing", "someone else's", "no cookie"])(
  "refuses a callback with a %s state before calling GitHub",
  async (kind) => {
    await store.seedUser(EMAIL);
    const jar: Jar = new Map();
    const own = (await authorize(jar)).searchParams.get("state") ?? "";
    const other = (await authorize(new Map())).searchParams.get("state") ?? "";
    if (kind === "no cookie") jar.delete("__Secure-authjs.state");
    const state = { wrong: "wrong", "someone else's": other, "no cookie": own }[kind];
    const params = new URLSearchParams({ code: CODE, ...(state ? { state } : {}) });
    const response = await route(jar, `/api/auth/callback/github?${params}`);
    absorb(jar, response);
    expect(response.headers.get("location")).toBe(UNFINISHED);
    expect(github.calls).toEqual([]);
    expect(await signedInAs(jar)).toBeNull();
    assertPrivateLogs();
  },
);

it.each([
  ["linked", "/api/auth/callback/github", [SESSION]],
  ["matched by email", "/api/auth/callback/github", [SESSION]],
  ["matched by email", "/api/auth/callback//github", [SESSION]],
  ["matched by email", "/api/auth/callback/github/", [SESSION]],
  ["matched by email", "/api/auth/callback/github", [`${SESSION}.0`, `${SESSION}.1`]],
])(
  "a browser signed in as someone else becomes the %s member (%s, %j)",
  async (kind, path, names) => {
    const other = await store.seedUser("someone-else@example.test");
    const member = await store.seedUser(EMAIL);
    if (kind === "linked") await store.seedAccount(member, "github", String(GITHUB_ID));
    const token = "other-session-token";
    await store.adapter.createSession?.({
      sessionToken: token,
      userId: other,
      expires: new Date(Date.now() + 86_400_000),
    });
    const jar: Jar = new Map();
    const send = await callback(jar, path);
    const size = Math.ceil(token.length / names.length);
    for (const [index, name] of names.entries())
      jar.set(name, token.slice(index * size, (index + 1) * size));
    // The whole token, as the browser holds it before the callback.
    expect(await signedInAs(jar)).toBe(other);
    absorb(jar, await send());
    expect([...jar.keys()].filter((name) => name.includes("session-token"))).toEqual([SESSION]);
    expect(await signedInAs(jar)).toBe(member);
    expect(await store.accountOwner("github", String(GITHUB_ID))).toBe(member);
  },
);

it("a sign-in that fails leaves the current session alone", async () => {
  const other = await store.seedUser("someone-else@example.test");
  const jar: Jar = new Map();
  const send = await callback(jar);
  await store.adapter.createSession?.({
    sessionToken: "other-session-token",
    userId: other,
    expires: new Date(Date.now() + 86_400_000),
  });
  jar.set(`${SESSION}.0`, "other-session");
  jar.set(`${SESSION}.1`, "-token");
  github.emailsStatus = 503;
  absorb(jar, await send());
  expect(await signedInAs(jar)).toBe(other);
});

// Auth.js answers these with an error page, so they are no GitHub callback.
it.each([
  "/api//auth/callback/github",
  "//api/auth/callback/github",
  "/api/auth/callback/github/x",
])("%s keeps the email sign-in's path", async (path) => {
  expect(isGithubCallback(path)).toBe(false);
  const response = await route(new Map(), `${path}?code=${CODE}`);
  expect(response.headers.get("location") ?? "").not.toContain("/profile");
  expect(github.calls).toEqual([]);
});

it.each(CALLS)(
  "someone leaving during the %s request stops it and every later one",
  async (call) => {
    await store.seedUser(EMAIL);
    const jar: Jar = new Map();
    const state = (await authorize(jar)).searchParams.get("state") ?? "";
    const leave = new AbortController();
    github.hang = call;
    github.onHang = () => leave.abort();
    const response = await GET(
      new NextRequest(
        `${BASE}/api/auth/callback/github?${new URLSearchParams({ code: CODE, state })}`,
        { headers: { cookie: cookieHeader(jar) }, signal: leave.signal },
      ),
    );
    expect(response.status).toBe(499);
    expect(github.aborted).toBe(1);
    // Were the abandoned handler still working, this would let it go on.
    github.hang = undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(github.calls).toEqual(CALLS.slice(0, CALLS.indexOf(call) + 1));
    expect(github.aborted).toBe(1);
    expect(await store.accountCount()).toBe(0);
    assertPrivateLogs();
  },
);

it("a GitHub request made after the callback has ended is never sent", async () => {
  const late = new Array<() => Promise<Response>>();
  const answer = await withGithubCallbackDeadline(async () => {
    late.push(AsyncLocalStorage.bind(() => githubFetch("https://api.github.com/user")));
    return "done";
  }, new NextRequest(BASE));
  expect(answer).toBe("done");
  await expect(late[0]?.()).rejects.toThrow("sign-in has ended");
  expect(github.calls).toEqual([]);
});

it.each(CALLS)("does not follow a redirect from the %s endpoint", async (call) => {
  await store.seedUser(EMAIL);
  const jar: Jar = new Map();
  const send = await callback(jar);
  github.redirects = call;
  const response = await send();
  absorb(jar, response);
  expect(response.headers.get("location")).toBe(UNFINISHED);
  expect(github.calls.at(-1)).toBe(call);
  expect(await signedInAs(jar)).toBeNull();
});

it("logs a failed body read as one", async () => {
  const body = new ReadableStream({ start: (controller) => controller.error(new Error(EMAIL)) });
  const response = await POST(
    new NextRequest(`${BASE}/api/auth/callback/github`, { method: "POST", body, duplex: "half" }),
  );
  expect(response.status).toBe(400);
  expect(logs).toEqual([
    ["[auth] Login-only request refused", expect.objectContaining({ reason: "request-body" })],
  ]);
  assertPrivateLogs();
});

it("leaves every other cookie and request alone", async () => {
  const seen: Array<string | null> = [];
  platform.handler = async (request) => {
    seen.push(request.headers.get("cookie"));
    return new Response(null);
  };
  const jar: Jar = new Map([
    ["first", "1"],
    [SESSION, "current"],
    ["authjs.session-token", "current"],
    ["last", "2"],
  ]);
  const all = cookieHeader(jar);
  await Promise.all(
    [
      "/api/auth/callback/github",
      "/api/auth/callback/postmark?email=a%40example.test&token=b&again=1",
      "/api/auth/session",
    ].map((path) => route(jar, path)),
  );
  expect(seen).toHaveLength(3);
  expect(seen.filter((cookie) => cookie === "first=1; last=2")).toHaveLength(1);
  expect(seen.filter((cookie) => cookie === all)).toHaveLength(2);
});

it("outside existing-member mode the handler gets the original request", async () => {
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  let seen: Request | undefined;
  platform.handler = async (request) => {
    seen = request;
    return new Response(null);
  };
  const request = new NextRequest(`${BASE}/api/auth/callback/github`, {
    headers: { cookie: `${SESSION}=current` },
  });
  await GET(request);
  expect(seen).toBe(request);
});

/**
 * A fresh route, as after a deploy. Its first requests for the provider list get
 * the `odd` answers, later ones Auth.js's own.
 */
async function freshRoute(...odd: (() => Promise<Response>)[]) {
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  vi.resetModules();
  const fresh = await import("../../src/app/api/auth/[...nextauth]/route");
  const seen = { lists: 0, reached: new Array<string>() };
  platform.handler = (request) => {
    const path = new URL(request.url).pathname.replace("/api/auth/", "");
    if (path === "providers") {
      seen.lists += 1;
      return odd.shift()?.() ?? Auth(request, config);
    }
    seen.reached.push(path);
    return Promise.resolve(new Response("from Auth.js"));
  };
  const ask = async (path: string) => {
    const response = await fresh.GET(new NextRequest(`${BASE}/api/auth/${path}`));
    return response.headers.get("location") ?? (await response.text());
  };
  return { seen, ask };
}

it.each([
  ["an empty list", () => Promise.resolve(Response.json({}))],
  ["null", () => Promise.resolve(Response.json(null))],
  ["an array", () => Promise.resolve(Response.json(["postmark"]))],
  ["a number", () => Promise.resolve(Response.json(1))],
  ["an answer that can't be read", () => Promise.resolve(new Response("<html>"))],
  ["an error answer", () => Promise.resolve(Response.json({ message: "no" }, { status: 500 }))],
  ["a rejected call", () => Promise.reject(new Error("synthetic"))],
  [
    "a call that throws at once",
    () => {
      throw new Error("synthetic");
    },
  ],
])("a provider list that is %s is not remembered", async (_kind, odd) => {
  const { seen, ask } = await freshRoute(odd, odd);
  expect(await ask("callback/github")).toBe("from Auth.js");
  expect(await ask("callback/github")).toBe("from Auth.js");
  expect(seen).toEqual({ lists: 2, reached: ["callback/github", "callback/github"] });
  // The first real list is the one that stays.
  expect(await ask("callback/github")).toBe("from Auth.js");
  expect(await ask("callback/google")).toBe(`${BASE}/login`);
  expect(await ask("callback/github")).toBe("from Auth.js");
  expect(seen.lists).toBe(3);
  expect(seen.reached).toHaveLength(4);
});

it("asks for the provider list once, and only for a named provider", async () => {
  const { seen, ask } = await freshRoute();
  await ask("session");
  await ask("signin");
  await ask("callback/postmark");
  expect(await ask("webauthn-options/google")).toBe("from Auth.js");
  expect(seen.lists).toBe(0);
  expect(await ask("signin/google")).toBe(`${BASE}/login`);
  expect(await ask("callback/google")).toBe(`${BASE}/login`);
  expect(await ask("signin/github")).toBe("from Auth.js");
  expect(await ask("webauthn-options")).toBe("from Auth.js");
  expect(seen.lists).toBe(1);
});

it("every mode checks state and PKCE, and beta and standard sign-in keep plain fetch", () => {
  const options = { clientId: "synthetic", clientSecret: "synthetic" };
  const standard = createGithubProvider(options).options;
  expect(standard).toHaveProperty("checks", ["pkce", "state"]);
  expect(standard?.[customFetch]).toBeUndefined();
  const loginOnly = createGithubProvider({ ...options, findMember }).options;
  expect(loginOnly).toHaveProperty("checks", ["pkce", "state"]);
  expect(loginOnly?.[customFetch]).toBe(githubFetch);
});

it.each([
  "https://example.test/user",
  "http://api.github.com/user",
  "https://api.github.com.example.test/user",
  "https://api.github.com@example.test/user",
])("the GitHub fetch refuses %s", async (url) => {
  await expect(githubFetch(url)).rejects.toThrow("not to GitHub");
  expect(github.calls).toEqual([]);
});

it.each(CALLS)("gives up on a %s request that never answers", async (call) => {
  await store.seedUser(EMAIL);
  const jar: Jar = new Map();
  const send = await callback(jar);
  github.hang = call;
  const { response, elapsed } = await timed(send);
  absorb(jar, response);
  expect(elapsed).toBeGreaterThanOrEqual(GITHUB_CALL_TIMEOUT_MS);
  expect(elapsed).toBeLessThan(GITHUB_CALLBACK_TIMEOUT_MS);
  expect(response.headers.get("location")).toBe(UNFINISHED);
  expect(github.calls.at(-1)).toBe(call);
  expect(github.aborted).toBeGreaterThan(0);
  expect(logs.filter(([line]) => line === GITHUB_SIGN_IN_TIMED_OUT)).toHaveLength(1);
  expect(await signedInAs(jar)).toBeNull();
  assertPrivateLogs();
});

it("limits the whole callback when each request is only slow", async () => {
  await store.seedUser(EMAIL);
  const jar: Jar = new Map();
  const send = await callback(jar);
  // Under the limit each time, over it together.
  github.delayMs = 3600;
  const { response, elapsed } = await timed(send);
  absorb(jar, response);
  expect(elapsed).toBeGreaterThanOrEqual(GITHUB_CALLBACK_TIMEOUT_MS);
  expect(elapsed).toBeLessThan(GITHUB_CALLBACK_TIMEOUT_MS + LOGIN_ONLY_RESPONSE_FLOOR_MS + 100);
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(UNFINISHED);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(logs.filter(([line]) => line === GITHUB_SIGN_IN_TIMED_OUT)).toHaveLength(1);
  // The request still in flight stopped, and nothing signs in afterwards.
  expect(github.calls).toEqual(["token", "user", "emails"]);
  await vi.advanceTimersByTimeAsync(GITHUB_CALLBACK_TIMEOUT_MS);
  expect(await signedInAs(jar)).toBeNull();
  expect(await store.accountCount()).toBe(0);
  assertPrivateLogs();
});

it("a failed email request is a failure, not an unverified address", async () => {
  await store.seedUser(EMAIL);
  github.emailsStatus = 503;
  const response = await (await callback(new Map()))();
  expect(response.headers.get("location")).toBe(UNFINISHED);
  assertPrivateLogs();
});

it("keeps the floor for a slow callback without raising the floor alarm", async () => {
  await store.seedUser(EMAIL);
  const send = await callback(new Map());
  github.delayMs = 400;
  const { response, elapsed } = await timed(send);
  expect(response.headers.get("location")).toBe(`${BASE}/profile`);
  expect(elapsed).toBeGreaterThan(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  expect(elapsed % LOGIN_ONLY_RESPONSE_FLOOR_MS).toBe(0);
  await flushAfter();
  expect(logs).toEqual([]);
  // The same delay on an email sign-in still alarms.
  platform.handler = async () => {
    await onClock(new Promise((resolve) => setTimeout(resolve, 1200)));
    return new Response(null);
  };
  const email = await timed(() => route(new Map(), "/api/auth/session"));
  expect(email.elapsed).toBe(2 * LOGIN_ONLY_RESPONSE_FLOOR_MS);
  await flushAfter();
  expect(logs).toEqual([[LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED]]);
});

it("callbacks stuck on GitHub take no email sign-in slot, and refuse the next one", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let started = 0;
  platform.handler = () => {
    started += 1;
    return new Promise(() => {});
  };
  const stuck = Array.from({ length: GITHUB_MAX_HELD_CALLBACKS }, () =>
    route(new Map(), "/api/auth/callback/github"),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toBe(GITHUB_MAX_HELD_CALLBACKS);

  const refused = await route(new Map(), "/api/auth/callback/github");
  expect(refused.status).toBe(302);
  expect(refused.headers.get("location")).toBe(UNFINISHED);
  expect(refused.headers.get("cache-control")).toBe("no-store");
  expect(started).toBe(GITHUB_MAX_HELD_CALLBACKS);

  const email = freeSlots(admitLoginOnlyRequest, LOGIN_ONLY_MAX_HELD_REQUESTS);
  expect(email.count).toBe(LOGIN_ONLY_MAX_HELD_REQUESTS);
  const released = email.release();
  await vi.advanceTimersByTimeAsync(GITHUB_CALLBACK_TIMEOUT_MS + LOGIN_ONLY_RESPONSE_FLOOR_MS);
  await released;
  const answers = await Promise.all(stuck);
  expect(new Set(answers.map((response) => response.headers.get("location")))).toEqual(
    new Set([UNFINISHED]),
  );

  const callbacks = freeSlots(admitGithubCallback, GITHUB_MAX_HELD_CALLBACKS);
  expect(callbacks.count).toBe(GITHUB_MAX_HELD_CALLBACKS);
  const done = callbacks.release();
  await vi.advanceTimersByTimeAsync(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  await done;
});

it("a full set of email sign-ins does not refuse a GitHub callback", async () => {
  await store.seedUser(EMAIL);
  const send = await callback(new Map());
  const email = freeSlots(admitLoginOnlyRequest, LOGIN_ONLY_MAX_HELD_REQUESTS);
  expect((await route(new Map(), "/api/auth/session")).status).toBe(429);
  expect((await send()).headers.get("location")).toBe(`${BASE}/profile`);
  await email.release();
});
