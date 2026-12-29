import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { ERASURE_SENTINEL_EMAIL, ERASURE_SENTINEL_USER_ID } from "@egghead/core/erasure-sentinel";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTH_QUERY_FINGERPRINTS,
  authQueryFingerprint,
} from "../../src/db/auth-query-fingerprints";

// The assembled app: real route, Auth.js, providers, storage guards and SQL
// guard. Only Next's platform context, the SQL transport and GitHub are fake.
type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  accounts: new Array<Record<string, unknown>>(),
  sessions: new Map<string, Record<string, unknown>>(),
  suppressed: new Set<string>(),
  /** Every statement sent, as its fingerprint. */
  sql: new Array<string>(),
  fails: false,
  /** Runs while a statement is with the database, before it answers. */
  during: async (_sql: string): Promise<void> => {},
  run: (_sql: string, _values: readonly unknown[]): Record<string, unknown>[] | number => {
    throw new Error("Unset database");
  },
}));
vi.mock("mysql2/promise", () => ({
  default: {
    createPool: () => {
      const query = async (
        input: string | { sql: string; rowsAsArray?: boolean },
        values: readonly unknown[] = [],
      ) => {
        const sql = typeof input === "string" ? input : input.sql;
        db.sql.push(authQueryFingerprint(sql));
        if (db.fails) throw new Error("synthetic database failure private@example.test");
        const result = db.run(sql, values);
        await db.during(authQueryFingerprint(sql));
        if (typeof result === "number") return [{ affectedRows: result }, []];
        if (typeof input === "string" || !input.rowsAsArray) return [result, []];
        const columns = sql.slice(7, sql.indexOf(" from ")).split(", ");
        return [result.map((row) => columns.map((column) => row[column] ?? null)), []];
      };
      return {
        query,
        execute: query,
        end: async () => {},
        pool: { on: () => {} },
        // One transaction at a time: a rollback puts back what it found.
        getConnection: async () => {
          const copy = () => structuredClone([db.users, db.accounts, db.sessions] as const);
          let before = copy();
          return {
            query,
            execute: query,
            beginTransaction: async () => {
              before = copy();
            },
            commit: async () => {},
            rollback: async () => {
              const [users, accounts, sessions] = before;
              db.users = users;
              db.accounts = accounts;
              db.sessions = sessions;
            },
            release: () => {},
          };
        },
      };
    },
  },
}));
vi.mock("next/server", async (importOriginal) => {
  const { AsyncLocalStorage: Native } = await import("node:async_hooks");
  vi.stubGlobal("AsyncLocalStorage", Native);
  return { ...(await importOriginal<Record<string, unknown>>()), after: () => {} };
});
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  // The response floor: skip the wait and move the clock it reads. Its timing
  // has its own tests.
  setTimeout: async (ms: number) => {
    clock.skipped += ms;
  },
}));
const clock = vi.hoisted(() => ({ skipped: 0 }));
const headers = new Headers({ host: "github-sign-in.example.test", "x-forwarded-proto": "https" });
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock("next/headers", () => ({
  headers: async () => headers,
  cookies: async () => ({ getAll: () => [], set: () => {} }),
}));

const BASE = "https://github-sign-in.example.test";
const KEY = "synthetic-github-sign-in-suppression";
const MEMBER = "member@example.test";
const OTHER = "other-member@example.test";
const UNKNOWN = "nobody@example.test";
const CODE = "synthetic-private-code";
const ACCESS_TOKEN = "synthetic-private-access-token";
const GITHUB_ID = 42_000_002;
const NO_MEMBER = `${BASE}/login?error=GithubNoMember`;
const UNVERIFIED = `${BASE}/login?error=GithubEmailUnverified`;
const SESSION = "__Secure-authjs.session-token";
const UNFINISHED = `${BASE}/login?error=OAuthCallbackError`;

const Q = AUTH_QUERY_FINGERPRINTS;
/** The column comparison is accent- and case-insensitive, like the database's. */
const collates = (left: unknown, right: unknown) =>
  String(left).localeCompare(String(right), "en", { sensitivity: "base" }) === 0;
/** One row under both bare and table-qualified column names. */
const columns = (table: string, row: Row = {}) =>
  Object.fromEntries(
    Object.entries(row).flatMap(([name, value]) => [
      [`\`${name}\``, value],
      [name, value],
      [`\`${table}\`.\`${name}\``, value],
    ]),
  );
const userRow = (row: Row | undefined) => columns("egghead_User", row);

db.run = (raw, values) => {
  const sql = authQueryFingerprint(raw);
  const [first, second, third] = values;
  // Beta reads suppression through its own content query.
  if (sql.startsWith("select ") && sql.includes("from `egghead_ErasureSuppression`"))
    return db.suppressed.has(String(first))
      ? [columns("egghead_ErasureSuppression", { hmac: first })]
      : [];
  if (sql === Q.userById || sql === Q.userByIdForUpdate)
    return [...db.users.values()].filter((u) => u["id"] === first).map(userRow);
  if (sql === Q.userByEmail)
    return [...db.users.values()].filter((u) => collates(u["email"], first)).map(userRow);
  // A left join: a link without its user keeps its own columns and has null for
  // the rest, which the real adapter reads as no user.
  if (sql === Q.userByAccount)
    return db.accounts
      .filter((a) => a["providerAccountId"] === first && a["provider"] === second)
      .map((a) =>
        Object.assign(columns("egghead_Account", a), userRow(db.users.get(String(a["userId"])))),
      );
  if (sql === Q.linkAccount) {
    const [userId, type, provider, providerAccountId] = values;
    db.accounts.push({ userId, type, provider, providerAccountId });
    return 1;
  }
  if (sql === Q.createSession) {
    db.sessions.set(String(first), { sessionToken: first, userId: second, expires: third });
    return 1;
  }
  if (sql === Q.deleteSession) return db.sessions.delete(String(first)) ? 1 : 0;
  if (sql === Q.deleteOtherSessions) {
    for (const [token, { userId }] of db.sessions)
      if (userId === first && token !== second) db.sessions.delete(token);
    return 1;
  }
  if (sql === Q.renameUser) {
    const user = db.users.get(String(second));
    if (user) user["name"] = first;
    return user ? 1 : 0;
  }
  if (sql === Q.noteGithubDisconnected || sql === Q.noteGithubSignIn) {
    const user = db.users.get(String(second));
    if (!user) return 0;
    const { fields: before } = user;
    const fields: unknown = typeof before === "string" ? JSON.parse(before) : {};
    const key = sql === Q.noteGithubSignIn ? "githubSignedInAt" : "githubDisconnectedAt";
    user["fields"] = JSON.stringify(Object.assign({}, fields, { [key]: first }));
    return 1;
  }
  if (sql === Q.githubLinksByUser)
    return db.accounts
      .filter((a) => a["userId"] === first && a["provider"] === "github")
      .map((a) => columns("egghead_Account", a));
  if (sql === Q.deleteGithubLink) {
    const kept = db.accounts.filter(
      (a) =>
        a["userId"] !== first || a["provider"] !== "github" || a["providerAccountId"] !== second,
    );
    const deleted = db.accounts.length - kept.length;
    db.accounts = kept;
    return deleted;
  }
  const session = db.sessions.get(String(first));
  if (sql === Q.sessionByToken) return session ? [columns("egghead_Session", session)] : [];
  if (sql === Q.sessionAndUser)
    return session
      ? [
          {
            ...userRow(db.users.get(String(session["userId"]))),
            ...columns("egghead_Session", session),
          },
        ]
      : [];
  throw new Error("Unexpected statement");
};

/** What the fake GitHub answers. */
type GithubEmail = { email: string; primary: boolean; verified: boolean };
const github = {
  id: GITHUB_ID,
  emails: new Array<GithubEmail>(),
  down: "",
  /** The endpoints asked, in order, and what happens during each request. */
  calls: new Array<string>(),
  during: async (_call: string): Promise<void> => {},
  /** The most addresses GitHub gives per page, whatever is asked. */
  largestPage: 100,
};
/** The first page, with a `Link` to the next one when there is more. */
function emailPage(url: URL) {
  const size = Math.min(Number(url.searchParams.get("per_page") ?? 30), github.largestPage);
  const next = `<${url.origin}${url.pathname}?per_page=${size}&page=2>; rel="next"`;
  return Response.json(
    github.emails.slice(0, size),
    github.emails.length > size
      ? { headers: { link: `${next}, ${next.replace("next", "last")}` } }
      : {},
  );
}
const verified = (...emails: string[]) =>
  emails.map((email, index) => ({ email, primary: index === 0, verified: true }));
/** That many addresses nobody here has. */
const strangers = (count: number) =>
  Array.from({ length: count }, (_, index) => `stranger-${index}@example.test`);
const logs: unknown[][] = [];

function seedUser(id: string, email: string) {
  db.users.set(id, {
    id,
    name: "Synthetic",
    role: "user",
    email,
    fields: "{}",
    emailVerified: null,
    image: null,
    createdAt: "2026-12-01 00:00:00",
  });
}
function seedLink(userId: string, id = GITHUB_ID) {
  const providerAccountId = String(id);
  db.accounts.push({ userId, type: "oauth", provider: "github", providerAccountId });
}
/** What a Disconnect leaves on a member. */
function noteDisconnected(id = "member") {
  Object.assign(db.users.get(id) ?? {}, {
    fields: '{"githubDisconnectedAt":"2026-12-24T00:00:00.000Z"}',
  });
}
async function suppress(email: string) {
  db.suppressed.add(await suppressionHmac(email, KEY));
}

beforeEach(() => {
  vi.resetModules();
  db.users.clear();
  db.accounts.length = 0;
  db.sessions.clear();
  db.suppressed.clear();
  db.sql.length = 0;
  db.fails = false;
  db.during = async () => {};
  logs.length = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + clock.skipped);
  github.calls.length = 0;
  github.during = async () => {};
  Object.assign(github, { id: GITHUB_ID, emails: verified(MEMBER), down: "", largestPage: 100 });
  seedUser("member", MEMBER);
  seedUser("other", OTHER);
  for (const [name, value] of Object.entries({
    EGGHEAD_RUNTIME: "production",
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    DATABASE_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
    AUTH_DATABASE_URL: "mysql://auth:synthetic@aws.connect.psdb.cloud/egghead",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY,
    AUTH_SECRET: "synthetic-github-sign-in-secret",
    AUTH_URL: BASE,
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.test",
    SEND_EMAILS: "true",
    GITHUB_CLIENT_ID: "synthetic-github",
    GITHUB_CLIENT_SECRET: "synthetic-github-secret",
    CREATE_USER_ON_LOGIN: "true",
  }))
    vi.stubEnv(name, value);
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call = url.pathname.split("/").at(-1);
    if (!["github.com", "api.github.com"].includes(url.hostname))
      throw new Error("Unexpected network");
    github.calls.push(String(call));
    await github.during(String(call));
    if (github.down === call) return Response.json({ message: "down" }, { status: 503 });
    if (call === "access_token")
      return Response.json({ access_token: ACCESS_TOKEN, token_type: "bearer", scope: "" });
    if (call === "user")
      return Response.json({
        id: github.id,
        login: "octo",
        name: null,
        email: null,
        avatar_url: "",
      });
    return emailPage(url);
  });
  for (const method of ["error", "warn", "info", "log", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Jar = Map<string, string>;
async function request(jar: Jar, path: string, body?: URLSearchParams, signal?: AbortSignal) {
  const { NextRequest } = await import("next/server");
  const { GET, POST } = await import("../../src/app/api/auth/[...nextauth]/route");
  const input = new NextRequest(`${BASE}/api/auth/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
      "content-type": "application/x-www-form-urlencoded",
    },
    ...(body ? { body } : {}),
    ...(signal ? { signal } : {}),
  });
  const response = body ? await POST(input) : await GET(input);
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    const value = pair.slice(index + 1);
    if (value) jar.set(pair.slice(0, index), value);
    else jar.delete(pair.slice(0, index));
  }
  return response;
}

/** Ask to sign in, and report where the browser is sent. */
async function startSignIn(jar: Jar) {
  const csrf: unknown = await (await request(jar, "csrf")).json();
  const csrfToken = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof csrfToken !== "string") throw new Error("Missing CSRF token");
  const start = await request(
    jar,
    "signin/github",
    new URLSearchParams({ csrfToken, callbackUrl: `${BASE}/profile` }),
  );
  return new URL(start.headers.get("location") ?? "");
}
/** Sign in from the start, and report where the browser ends up. */
async function signIn(
  jar: Jar = new Map(),
  answer: Record<string, string> = { code: CODE },
  signal?: AbortSignal,
) {
  const authorize = await startSignIn(jar);
  const state = authorize.searchParams.get("state");
  const before = db.sql.length;
  const response = await request(
    jar,
    `callback/github?${new URLSearchParams({ ...(state ? { state } : {}), ...answer })}`,
    undefined,
    signal,
  );
  const sql = db.sql.slice(before);
  return { authorize, response, sql, location: response.headers.get("location") };
}
async function sessionUser(jar: Jar) {
  const session: unknown = await (await request(jar, "session")).json();
  const user = session && typeof session === "object" ? Reflect.get(session, "user") : null;
  return user ? Reflect.get(user, "id") : null;
}

/** Nothing but a session and its time may ever be written, and logs stay value-free. */
function expectNoOtherWrites(before: { users: number; accounts: number }) {
  expect({ users: db.users.size, accounts: db.accounts.length }).toEqual(before);
  const writes = db.sql.filter((sql) => !/^select /i.test(sql));
  expect(new Set(writes)).toEqual(
    new Set(db.sessions.size > 0 ? [Q.createSession, Q.noteGithubSignIn] : []),
  );
}
const counts = () => ({ users: db.users.size, accounts: db.accounts.length });
const fieldsOf = (id: string): unknown => JSON.parse(String(db.users.get(id)?.["fields"]));
const TIME: unknown = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
/** What a GitHub sign-in leaves on the member, even once they have signed out. */
const SIGNED_IN = { githubSignedInAt: TIME };
function expectPrivateLogs() {
  const output = inspect(logs, { depth: 8 });
  for (const value of ["example.test", CODE, ACCESS_TOKEN, String(GITHUB_ID)])
    expect(output).not.toContain(value);
}
async function expectSignedIn(id: string) {
  const before = counts();
  const jar: Jar = new Map();
  const { location } = await signIn(jar);
  expect(location).toBe(`${BASE}/profile`);
  expect(await sessionUser(jar)).toBe(id);
  expect(fieldsOf(id)).toEqual(SIGNED_IN);
  expectNoOtherWrites(before);
  expectPrivateLogs();
}
async function expectRefused(expected: string) {
  const before = counts();
  const jar: Jar = new Map();
  const { response, location } = await signIn(jar);
  expect(location).toBe(expected);
  expect(await sessionUser(jar)).toBeNull();
  expect(db.sessions.size).toBe(0);
  expectNoOtherWrites(before);
  expectPrivateLogs();
  return response;
}

describe("existing members sign in", () => {
  it("offers GitHub next to email links", async () => {
    expect(Object.keys(await (await request(new Map(), "providers")).json())).toEqual([
      "github",
      "postmark",
    ]);
  });
  it("and the session answer holds only what the site uses", async () => {
    const jar: Jar = new Map();
    await signIn(jar);
    const [[token, stored] = []] = [...db.sessions];
    const member = db.users.get("member");
    // Every stored column has a value, so none can be sent unnoticed.
    const image = "https://images.example.test/member.png";
    Object.assign(member ?? {}, {
      role: "contributor",
      fields: '{"synthetic":"private"}',
      emailVerified: "2026-12-02 00:00:00.000",
      image,
    });
    expect(Object.values(member ?? {})).not.toContain(null);
    const expected = {
      user: { id: "member", name: "Synthetic", email: MEMBER, image, role: "contributor" },
      expires: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    };
    const answer = await (await request(jar, "session")).text();
    expect(JSON.parse(answer)).toEqual(expected);
    // Server code gets the same answer.
    const { auth } = await import("../../src/server/auth");
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    headers.set("cookie", `${SESSION}=${String(token)}`);
    try {
      expect(await withLoginOnlyRequestPhase(async () => auth())).toEqual(expected);
    } finally {
      headers.delete("cookie");
    }
    expect(stored).toMatchObject({ userId: "member" });
    expect(answer).not.toContain(String(token));
  });
  it("on the production apex, which needs no pilot flag", async () => {
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
    await expectSignedIn("member");
    db.sessions.clear();
    db.sql.length = 0;
    github.emails = verified(UNKNOWN);
    await expectRefused(NO_MEMBER);
  });
  it("by a linked GitHub id, whatever its addresses", async () => {
    seedLink("member");
    github.emails = verified(UNKNOWN);
    await expectSignedIn("member");
  });
  it("by a linked GitHub id with no verified address", async () => {
    seedLink("member");
    github.emails = [{ email: MEMBER, primary: true, verified: false }];
    await expectSignedIn("member");
  });
  it("by a verified primary address, and writes no link", async () => {
    await expectSignedIn("member");
  });
  it("by any other verified address, in any case", async () => {
    github.emails = verified(UNKNOWN, "work@example.test", MEMBER.toUpperCase());
    await expectSignedIn("member");
  });
  it.each(["by address", "by link"])("when their stored address has capitals, %s", async (how) => {
    seedUser("member", "Member@Example.test");
    if (how === "by link") seedLink("member");
    await expectSignedIn("member");
  });
  it("by the last of 99 addresses", async () => {
    github.emails = verified(...strangers(98), MEMBER);
    await expectSignedIn("member");
  });
  // GitHub may add its own address to the answer as `iss` (RFC 9207).
  it.each([
    ["with GitHub's own `iss`", { iss: "https://github.com/login/oauth" }],
    ["with no `iss`", {}],
  ])("when GitHub answers %s", async (_which, extra) => {
    const before = counts();
    const jar: Jar = new Map();
    const { location } = await signIn(jar, { code: CODE, ...extra });
    expect(location).toBe(`${BASE}/profile`);
    expect(await sessionUser(jar)).toBe("member");
    expectNoOtherWrites(before);
  });
  it("again and again, still without a link", async () => {
    await signIn();
    await expectSignedIn("member");
  });
  it("from two GitHub accounts that verified the same address", async () => {
    await expectSignedIn("member");
    github.id += 1;
    await expectSignedIn("member");
  });
  it("as the linked member when the address belongs to another", async () => {
    seedLink("member");
    github.emails = verified(OTHER);
    await expectSignedIn("member");
  });
  it.each([
    ["another member", OTHER, "other", false],
    ["themselves", MEMBER, "member", false],
    ["another member, in a split cookie", OTHER, "other", true],
  ])("and end the session of %s in that browser", async (_who, email, id, split) => {
    const elsewhere: Jar = new Map();
    const jar: Jar = new Map();
    github.emails = verified(email);
    await signIn(elsewhere);
    await signIn(jar);
    expect(await sessionUser(jar)).toBe(id);
    const old = jar.get(SESSION) ?? "";
    if (split) {
      jar.delete(SESSION);
      jar.set(`${SESSION}.1`, old.slice(20)).set(`${SESSION}.0`, old.slice(0, 20));
    }
    github.emails = verified(MEMBER);
    await signIn(jar);
    expect(await sessionUser(jar)).toBe("member");
    expect(db.sessions.has(old)).toBe(false);
    // Only that browser's session ends.
    expect(await sessionUser(elsewhere)).toBe(id);
    expect(db.sessions.size).toBe(2);
    expectPrivateLogs();
  });
  it("even when the old session cannot be ended", async () => {
    const jar: Jar = new Map();
    await signIn(jar);
    db.during = async (sql) => {
      if (sql === Q.deleteSession) throw new Error(`failed for ${MEMBER}`);
    };
    expect((await signIn(jar)).location).toBe(`${BASE}/profile`);
    expect(await sessionUser(jar)).toBe("member");
    expect(logs).toEqual([["[auth] GitHub sign-in could not end the replaced session"]]);
  });
  it("until their own address is suppressed", async () => {
    const jar: Jar = new Map();
    await signIn(jar);
    expect(await sessionUser(jar)).toBe("member");
    await suppress(MEMBER);
    expect(await sessionUser(jar)).toBeNull();
  });
});

/** Everything a browser can see, without the random values and times in cookies. */
async function shape(response: Response) {
  const visible = [...response.headers].map(([name, value]) => [
    name,
    name === "set-cookie" ? value.replace(/=[^;]*/, "=").replace(/expires=[^;]*/i, "") : value,
  ]);
  return { status: response.status, headers: visible, body: await response.text() };
}

describe("everyone else is refused", () => {
  // Same response for each, so it never says which one a person is.
  const nobody: Record<string, () => Promise<void> | void> = {
    unknown: () => {
      github.emails = verified(UNKNOWN);
    },
    "erased, address suppressed": async () => {
      db.users.delete("member");
      await suppress(MEMBER);
    },
    "erased, link left behind": () => {
      db.users.delete("member");
      seedLink("member");
    },
    "suppressed member": () => suppress(MEMBER),
    "suppressed second address": async () => {
      github.emails = verified(MEMBER, UNKNOWN);
      await suppress(UNKNOWN);
    },
    "linked, own address suppressed": async () => {
      seedLink("member");
      github.emails = verified(UNKNOWN);
      await suppress(MEMBER);
    },
    "linked, GitHub address suppressed": async () => {
      seedLink("member");
      github.emails = verified(UNKNOWN);
      await suppress(UNKNOWN);
    },
    "linked and refused, address of a healthy member": async () => {
      seedLink("member");
      github.emails = verified(OTHER);
      await suppress(MEMBER);
    },
    "two members": () => {
      github.emails = verified(MEMBER, OTHER);
    },
    "disconnected, by address": () => noteDisconnected(),
    "disconnected, link stored since": () => {
      noteDisconnected();
      seedLink("member");
    },
    "disconnected, linked, address of a healthy member": () => {
      noteDisconnected();
      seedLink("member");
      github.emails = verified(OTHER);
    },
    "two members, one disconnected": () => {
      noteDisconnected();
      github.emails = verified(MEMBER, OTHER);
    },
    "erasure sentinel by address": () => {
      seedUser(ERASURE_SENTINEL_USER_ID, ERASURE_SENTINEL_EMAIL);
      github.emails = verified(ERASURE_SENTINEL_EMAIL);
    },
    "erasure sentinel by link": () => {
      seedUser(ERASURE_SENTINEL_USER_ID, ERASURE_SENTINEL_EMAIL);
      seedLink(ERASURE_SENTINEL_USER_ID);
    },
    "matching address unverified, another verified": () => {
      github.emails = [
        { email: MEMBER, primary: true, verified: false },
        { email: UNKNOWN, primary: false, verified: true },
      ];
    },
    "look-alike address": () => {
      github.emails = verified("mémber@example.test");
    },
  };
  it.each(Object.keys(nobody))("%s, with the one shared answer", async (kind) => {
    github.emails = verified(UNKNOWN);
    const expected = await shape(await expectRefused(NO_MEMBER));
    github.emails = verified(MEMBER);
    await nobody[kind]?.();
    expect(await shape(await expectRefused(NO_MEMBER))).toEqual(expected);
  });
  it.each(["matching", "linked and suppressed", "none"])(
    "no verified address (%s)",
    async (kind) => {
      github.emails = kind === "none" ? [] : [{ email: MEMBER, primary: true, verified: false }];
      if (kind === "linked and suppressed") {
        seedLink("member");
        await suppress(MEMBER);
      }
      await expectRefused(UNVERIFIED);
    },
  );
  it.each(["mémber@example.test", "ｍember@example.test"])(
    "a look-alike address is never looked up: %s",
    async (email) => {
      const lookups = async () => (await signIn()).sql.filter((sql) => sql === Q.userByEmail);
      expect(await lookups()).not.toEqual([]);
      github.emails = verified(email);
      expect(await lookups()).toEqual([]);
    },
  );
  it("a GitHub profile that nothing decided on", async () => {
    // Every older rule would accept this one: linked, verified and healthy.
    seedLink("member");
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    const callback = vi.spyOn(authConfig.callbacks, "signIn");
    expect((await signIn()).location).toBe(`${BASE}/profile`);
    const [decided] = callback.mock.calls[0] ?? [];
    if (!decided?.profile) throw new Error("Missing GitHub profile");
    const ask = async (input: typeof decided) =>
      withLoginOnlyRequestPhase(async () => authConfig.callbacks.signIn(input));
    expect(await ask(decided)).toBe(true);
    // The same profile. Entries leave out the decision, which has a symbol key.
    const undecided = Object.fromEntries(Object.entries(decided.profile));
    expect(undecided).toMatchObject({ id: GITHUB_ID, email: MEMBER });
    expect(await ask({ ...decided, profile: undecided })).toBe("/login?error=GithubNoMember");
  });
  it("a GitHub response cannot claim to be a member", async () => {
    github.emails = verified(UNKNOWN);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await real(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith("/user")) return response;
      const profile: unknown = await response.json();
      return Response.json({
        ...(profile && typeof profile === "object" ? profile : {}),
        email: MEMBER,
        "github-member-error": null,
      });
    });
    await expectRefused(NO_MEMBER);
  });
});

/** End the callback early, by hand, while its work goes on for a moment. */
async function earlyEnd(how: string) {
  const leave = new AbortController();
  const timers = vi.spyOn(globalThis, "setTimeout");
  const { GITHUB_CALLBACK_TIMEOUT_MS } = await import("../../src/coursebuilder/github-callback");
  const end = async () => {
    const limit = timers.mock.calls.find(([, delay]) => delay === GITHUB_CALLBACK_TIMEOUT_MS);
    if (!limit) throw new Error("Missing time limit");
    if (how === "the browser leaves") leave.abort();
    else limit[0]();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { signal: leave.signal, end };
}

describe("a sign-in that cannot finish", () => {
  it.each([
    ["no member", NO_MEMBER, () => (github.emails = verified(UNKNOWN))],
    ["no verified address", UNVERIFIED, () => (github.emails = [])],
    ["GitHub down", UNFINISHED, () => (github.down = "user")],
    ["a database failure", UNFINISHED, () => (db.fails = true)],
  ])("leaves the current session alone: %s", async (_why, expected, arrange) => {
    const jar: Jar = new Map();
    github.emails = verified(OTHER);
    await signIn(jar);
    arrange();
    expect((await signIn(jar)).location).toBe(expected);
    db.fails = false;
    expect(await sessionUser(jar)).toBe("other");
    expect(db.sessions.size).toBe(1);
    expect(db.sql).not.toContain(Q.deleteSession);
  });
  it.each([
    ["an unread second member", () => [MEMBER, ...strangers(99), OTHER], 100],
    ["an unread suppressed address", () => [MEMBER, ...strangers(99), UNKNOWN], 100],
    ["exactly one full page", () => [MEMBER, ...strangers(99)], 100],
    ["a short page that names a next one", () => [MEMBER, ...strangers(50)], 50],
  ])("fails closed on a list that may go on: %s", async (_kind, emails, largestPage) => {
    await suppress(UNKNOWN);
    Object.assign(github, { emails: verified(...emails()), largestPage });
    await expectRefused(UNFINISHED);
    // One page is read, and nobody is looked up from part of a list.
    expect(github.calls).toEqual(["access_token", "user", "emails"]);
    expect(db.sql).toEqual([]);
  });
  const linkToOther = () => {
    db.accounts.length = 0;
    seedLink("other");
  };
  const moveAddress = () => {
    seedUser("member", "moved@example.test");
    seedUser("other", MEMBER);
  };
  // The link is read for the choice, by Auth.js before its `signIn` callback,
  // then for the session. A change shows from the read after the one named.
  it.each([
    ["a link appears", "just after the choice", false, linkToOther, Q.userByEmail, 1, NO_MEMBER],
    [
      "a link appears",
      "just before the session",
      false,
      linkToOther,
      Q.userByAccount,
      2,
      UNFINISHED,
    ],
    ["the link moves", "just after the choice", true, linkToOther, Q.userByAccount, 1, NO_MEMBER],
    [
      "the link moves",
      "just before the session",
      true,
      linkToOther,
      Q.userByAccount,
      2,
      UNFINISHED,
    ],
    [
      "the address moves",
      "just after the choice",
      false,
      moveAddress,
      Q.userByEmail,
      1,
      UNFINISHED,
    ],
    [
      "the address moves",
      "just before the session",
      false,
      moveAddress,
      Q.userByAccount,
      2,
      UNFINISHED,
    ],
  ])(
    "%s to another member %s",
    async (_change, _when, linked, change, statement, read, expected) => {
      if (linked) seedLink("member");
      const jar: Jar = new Map();
      let reads = 0;
      db.during = async (sql) => {
        if (sql === statement && ++reads === read) change();
      };
      expect((await signIn(jar)).location).toBe(expected);
      expect(reads).toBeGreaterThanOrEqual(read);
      expect(db.sessions.size).toBe(0);
      expect(db.sql).not.toContain(Q.createSession);
      expect(await sessionUser(jar)).toBeNull();
      expectPrivateLogs();
    },
  );
  // A Disconnect that lands during the callback wins, wherever it lands.
  it.each([
    ["just after the choice, by address", false, Q.userByEmail, 1],
    ["just after the choice, by link", true, Q.userByAccount, 1],
    ["before Auth.js reads the member again", true, Q.userByAccount, 2],
    ["just before the session's own locked read", false, Q.userById, 1],
  ])("the member disconnects GitHub %s", async (_when, linked, statement, read) => {
    if (linked) seedLink("member");
    const jar: Jar = new Map();
    let reads = 0;
    db.during = async (sql) => {
      if (sql === statement && ++reads === read) noteDisconnected();
    };
    expect((await signIn(jar)).location).toBe(UNFINISHED);
    expect(db.sql).toContain(Q.userByIdForUpdate);
    expect(db.sql).not.toContain(Q.createSession);
    expect(db.sessions.size).toBe(0);
    expect(await sessionUser(jar)).toBeNull();
    expectPrivateLogs();
  });
  it("a member lookup outside a GitHub callback", async () => {
    const { getLoginOnlyAuthStorage } = await import("../../src/server/beta-auth-storage");
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    const { withGithubCallbackDeadline } = await import("../../src/coursebuilder/github-callback");
    const { NextRequest } = await import("next/server");
    const find = async () =>
      getLoginOnlyAuthStorage().findGithubMember({ id: String(GITHUB_ID), emails: [MEMBER] });
    await expect(withLoginOnlyRequestPhase(find)).rejects.toThrow("outside its callback");
    expect(db.sql).toEqual([]);
    const inside = async () => withGithubCallbackDeadline(find, new NextRequest(BASE));
    expect(await withLoginOnlyRequestPhase(inside)).toBe(MEMBER);
  });
  it.each([
    ["GET", "callback/github", true],
    ["GET", "callback/github/", true],
    ["GET", "callback//github//", true],
    ["GET", "/callback/github", true],
    ["GET", "callback/./github", true],
    ["GET", "callback\\github", true],
    ["POST", "callback/github", true],
    ["POST", "callback//github/", true],
    ["HEAD", "callback/github", false],
    ["GET", "callback/%67ithub", false],
    ["GET", "callback%2Fgithub", false],
    ["GET", "callback/github%2F", false],
    ["GET", "callback/github%20", false],
    ["GET", "callback/GitHub", false],
    ["GET", "Callback/github", false],
    ["GET", "callback/github;x", false],
    ["GET", "callback/github/x", false],
    ["POST", "callback/%67ithub", false],
  ])("%s %s is a GitHub callback, or nothing: %s", async (method, path, isCallback) => {
    const { NextRequest } = await import("next/server");
    const { GET, POST } = await import("../../src/app/api/auth/[...nextauth]/route");
    const jar: Jar = new Map();
    const state = (await startSignIn(jar)).searchParams.get("state") ?? "";
    const input = new NextRequest(
      `${BASE}/api/auth/${path}?${new URLSearchParams({ code: CODE, state })}`,
      { method, headers: { cookie: [...jar].map((pair) => pair.join("=")).join("; ") } },
    );
    const response = await (method === "POST" ? POST : GET)(input);
    const signedIn = response.headers.get("location") === `${BASE}/profile`;
    expect(signedIn).toBe(isCallback);
    expect(db.sessions.size).toBe(isCallback ? 1 : 0);
    if (!isCallback) expect([github.calls, db.sql]).toEqual([[], []]);
  });
  it("cancelled at GitHub", async () => {
    const { location, sql } = await signIn(new Map(), { error: "access_denied" });
    expect(location).toBe(UNFINISHED);
    expect(sql).toEqual([]);
    expectPrivateLogs();
  });
  it.each(["access_token", "user", "emails"])("GitHub's %s endpoint is down", async (call) => {
    seedLink("member");
    github.down = call;
    await expectRefused(UNFINISHED);
  });
  it("a wrong state, with the real cookies", async () => {
    const jar: Jar = new Map();
    const { location, sql } = await signIn(jar, { code: CODE, state: "forged" });
    expect(location).toBe(UNFINISHED);
    expect([github.calls, sql]).toEqual([[], []]);
    expect(await sessionUser(jar)).toBeNull();
  });
  it("another site's `iss`, with the real cookies and state", async () => {
    const jar: Jar = new Map();
    const answer = { code: CODE, iss: "https://github.example.test" };
    const { location, sql } = await signIn(jar, answer);
    expect(location).toBe(UNFINISHED);
    // Refused before the code is used or a member is looked up.
    expect([github.calls, sql]).toEqual([[], []]);
    expect(await sessionUser(jar)).toBeNull();
    expect(db.sessions.size).toBe(0);
    expectPrivateLogs();
  });
  it("no state cookie", async () => {
    const answer = await request(new Map(), `callback/github?code=${CODE}&state=forged`);
    expect(answer.headers.get("location")).toBe(UNFINISHED);
    expect(db.sql).toEqual([]);
    expect(db.sessions.size).toBe(0);
  });
  it("a database failure", async () => {
    const jar: Jar = new Map();
    db.fails = true;
    const { location } = await signIn(jar);
    expect(location).toBe(UNFINISHED);
    db.fails = false;
    expect(await sessionUser(jar)).toBeNull();
    expectPrivateLogs();
  });
  it.each([
    ["during the first of several member lookups", Q.userByEmail],
    ["during the last member read", Q.userById],
    ["during the locked read", Q.userByIdForUpdate],
    ["while the session is stored", Q.createSession],
    ["while its time is stored", Q.noteGithubSignIn],
  ])("the browser leaves %s", async (_when, statement) => {
    if (statement === Q.userByEmail) github.emails = verified(UNKNOWN, MEMBER, OTHER);
    const jar: Jar = new Map();
    const leave = new AbortController();
    db.during = async (sql) => {
      if (sql !== statement) return;
      leave.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const { response, sql } = await signIn(jar, { code: CODE }, leave.signal);
    expect(response.status).toBe(499);
    const sent = db.sql.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    // No statement follows the one that was already with the database.
    expect(sql.at(-1)).toBe(statement);
    expect(sql.filter((each) => each === statement)).toHaveLength(1);
    expect(db.sql).toHaveLength(sent);
    expect(db.sessions.size).toBe(0);
    db.during = async () => {};
    expect(await sessionUser(jar)).toBeNull();
    expectPrivateLogs();
  });
  const EARLY_ENDS: Array<[string, number, string | null]> = [
    ["the browser leaves", 499, null],
    ["the time limit passes", 302, UNFINISHED],
  ];
  it.each(EARLY_ENDS)(
    "%s during GitHub's answer: nothing follows",
    async (how, status, expected) => {
      const { signal, end } = await earlyEnd(how);
      github.during = async (call) => {
        if (call === "user") await end();
      };
      const { response, location } = await signIn(new Map(), { code: CODE }, signal);
      expect([response.status, location]).toEqual([status, expected]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(github.calls).toEqual(["access_token", "user"]);
      expect(db.sql).toEqual([]);
      expectPrivateLogs();
    },
  );
  it.each(["before", "while"])("a callback that ended %s the session is stored", async (when) => {
    // The database stays open here, so only the ended callback can stop it.
    const { getLoginOnlyAuthStorage } = await import("../../src/server/beta-auth-storage");
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    const { withGithubCallbackDeadline } = await import("../../src/coursebuilder/github-callback");
    const { NextRequest } = await import("next/server");
    const storage = getLoginOnlyAuthStorage();
    const expires = new Date("2099-01-01T00:00:00Z");
    db.sessions.set("old", { sessionToken: "old", userId: "other", expires });
    const leave = new AbortController();
    const cookie = `${SESSION}=old`;
    const input = new NextRequest(BASE, { headers: { cookie }, signal: leave.signal });
    db.during = async (sql) => {
      if (sql === Q.createSession) leave.abort();
    };
    const store = async () => {
      await storage.findGithubMember({ id: String(GITHUB_ID), emails: [MEMBER] });
      if (when === "before") leave.abort();
      return storage.createSession({ sessionToken: "new", userId: "member", expires });
    };
    const stored = withLoginOnlyRequestPhase(async () => withGithubCallbackDeadline(store, input));
    await expect(stored).rejects.toThrow("aborted");
    expect([...db.sessions.keys()]).toEqual(["old"]);
    expect(db.sql.includes(Q.createSession)).toBe(when === "while");
    expect(db.sql).not.toContain(Q.deleteSession);
    expect(logs).toEqual([]);
  });
  it.each(EARLY_ENDS)(
    "%s while the new session is stored: the old one stays",
    async (how, status, expected) => {
      const jar: Jar = new Map();
      github.emails = verified(OTHER);
      await signIn(jar);
      github.emails = verified(MEMBER);
      const { signal, end } = await earlyEnd(how);
      let finished = false;
      db.during = async (sql) => {
        if (sql !== Q.createSession) return;
        await end();
        finished = true;
      };
      const { response, location } = await signIn(jar, { code: CODE }, signal);
      expect([response.status, location]).toEqual([status, expected]);
      expect(finished).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(finished).toBe(true);
      // The new row is rolled back.
      expect(db.sessions.size).toBe(1);
      expect(db.sql).not.toContain(Q.deleteSession);
      db.during = async () => {};
      expect(await sessionUser(jar)).toBe("other");
      expectPrivateLogs();
    },
  );
  it.each(["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "AUTH_DATABASE_URL", "POSTMARK_API_KEY"])(
    "%s missing: the constrained configuration is still required",
    async (name) => {
      vi.stubEnv(name, undefined);
      seedLink("member");
      const { location } = await signIn();
      expect(location).toBe(UNFINISHED);
      expect(db.sql).toEqual([]);
      expect(db.sessions.size).toBe(0);
    },
  );
});

describe("saving a display name", () => {
  /** Send the profile page's name form from this browser; where it goes next. */
  async function rename(jar: Jar, name: string) {
    headers.set("cookie", [...jar].map((pair) => pair.join("=")).join("; "));
    const form = new FormData();
    form.set("name", name);
    try {
      const { updateProfileName } = await import("../../src/app/profile/actions");
      await updateProfileName(form);
      return "no redirect";
    } catch (error) {
      return error instanceof Error ? error.message : "";
    } finally {
      headers.delete("cookie");
    }
  }
  const NOT_SAVED = "redirect:/profile?error=name-not-saved";
  const nameOf = (id: string) => db.users.get(id)?.["name"];
  async function signedIn() {
    const jar: Jar = new Map();
    await signIn(jar);
    for (const id of ["member", "other"]) Object.assign(db.users.get(id) ?? {}, { name: "Before" });
    db.sql.length = 0;
    return jar;
  }

  it("stores the trimmed name for this member only", async () => {
    const jar = await signedIn();
    expect(await rename(jar, "  Åsa 🥚 ")).toBe("redirect:/profile?updated=name");
    expect([nameOf("member"), nameOf("other")]).toEqual(["Åsa 🥚", "Before"]);
    expect(db.sql.slice(-2)).toEqual([Q.renameUser, Q.userById]);
    // The same name again is still a success.
    expect(await rename(jar, "Åsa 🥚")).toBe("redirect:/profile?updated=name");
    expect(logs).toEqual([]);
  });
  it.each([
    ["the login may not write", Q.renameUser, "ER_COLUMNACCESS_DENIED_ERROR"],
    ["the read back fails", Q.userById, `ER_FOR_${MEMBER}`],
    ["another name was stored", Q.renameUser, "Changed"],
    ["the member is gone", Q.renameUser, "delete"],
  ])("says so and changes nothing when %s", async (_how, statement, effect) => {
    const jar = await signedIn();
    db.during = async (sql) => {
      if (sql !== statement) return;
      if (effect.startsWith("ER_"))
        throw Object.assign(new Error(`failed for ${MEMBER}`), { code: effect });
      if (effect === "delete") db.users.delete("member");
      else Object.assign(db.users.get("member") ?? {}, { name: effect });
    };
    expect(await rename(jar, "After")).toBe(NOT_SAVED);
    expect(nameOf("member")).toBe("Before");
    // A known code, or "other": never the message, nor a code it does not know.
    const code = effect === "ER_COLUMNACCESS_DENIED_ERROR" ? effect : "other";
    expect(logs).toEqual([["[profile] Display name was not saved", code]]);
  });
  it("writes nothing for a refused name or a signed-out browser", async () => {
    const jar = await signedIn();
    expect(await rename(jar, "   ")).toBe("redirect:/profile?error=invalid-name");
    expect(await rename(jar, "x".repeat(81))).toBe("redirect:/profile?error=invalid-name");
    expect(await rename(new Map(), "After")).toBe("redirect:/login?callbackUrl=%2Fprofile");
    expect(db.sql).not.toContain(Q.renameUser);
    expect(nameOf("member")).toBe("Before");
  });
});

describe("disconnecting GitHub", () => {
  /** Press Disconnect on the profile page in this browser. */
  async function disconnect(jar: Jar) {
    headers.set("cookie", [...jar].map((pair) => pair.join("=")).join("; "));
    try {
      const { disconnectGithubAccount } = await import("../../src/app/profile/actions");
      return await disconnectGithubAccount();
    } finally {
      headers.delete("cookie");
    }
  }

  it.each([
    ["linked", 1],
    ["linked twice", 2],
    ["matched by address only", 0],
  ])("turns it off for a member %s, and only for them", async (_how, links) => {
    Object.assign(db.users.get("member") ?? {}, { fields: '{"synthetic":{"kept":[1]}}' });
    for (let index = 0; index < links; index++) seedLink("member", GITHUB_ID + index);
    seedLink("other", GITHUB_ID + 9);
    db.accounts.push({ userId: "member", provider: "egghead", providerAccountId: "1" });
    const [here, elsewhere, theirs]: Jar[] = [new Map(), new Map(), new Map()];
    if (!here || !elsewhere || !theirs) throw new Error("Missing browsers");
    await signIn(here);
    await signIn(elsewhere);
    github.id += 9;
    await signIn(theirs);
    github.id = GITHUB_ID;

    expect(await disconnect(here)).toEqual({ status: "disconnected" });
    expect(fieldsOf("member")).toEqual({
      synthetic: { kept: [1] },
      ...SIGNED_IN,
      githubDisconnectedAt: TIME,
    });
    expect(fieldsOf("other")).toEqual(SIGNED_IN);
    expect(db.accounts.map((a) => [a["userId"], a["provider"]])).toEqual([
      ["other", "github"],
      ["member", "egghead"],
    ]);
    // This browser stays signed in, the member's others do not, nobody else changes.
    expect(await sessionUser(here)).toBe("member");
    expect(await sessionUser(elsewhere)).toBeNull();
    expect(await sessionUser(theirs)).toBe("other");
    expect(await (await request(here, "session")).text()).not.toContain("githubDisconnected");
    expect((await signIn()).location).toBe(NO_MEMBER);
    github.id = GITHUB_ID + 1;
    expect((await signIn()).location).toBe(NO_MEMBER);
    expect(await disconnect(here)).toEqual({ status: "disconnected" });
    expectPrivateLogs();
  });
  it.each([
    ["the note", Q.noteGithubDisconnected],
    ["reading the links", Q.githubLinksByUser],
    ["a link", Q.deleteGithubLink],
    ["the other sessions", Q.deleteOtherSessions],
  ])("changes nothing when it fails at %s", async (_step, statement) => {
    seedLink("member");
    const jar: Jar = new Map();
    await signIn(new Map());
    await signIn(jar);
    db.during = async (sql) => {
      if (sql === statement) throw new Error(`failed for ${MEMBER}`);
    };
    expect(await disconnect(jar)).toEqual({ status: "error" });
    db.during = async () => {};
    expect(fieldsOf("member")).toEqual(SIGNED_IN);
    expect([db.accounts.length, db.sessions.size]).toEqual([1, 2]);
    expect((await signIn()).location).toBe(`${BASE}/profile`);
    expectPrivateLogs();
  });
  it("reports a note the database did not keep", async () => {
    seedLink("member");
    const jar: Jar = new Map();
    await signIn(jar);
    db.during = async (sql) => {
      if (sql === Q.noteGithubDisconnected)
        Object.assign(db.users.get("member") ?? {}, { fields: "null" });
    };
    expect(await disconnect(jar)).toEqual({ status: "error" });
    expect([fieldsOf("member"), db.accounts.length]).toEqual([SIGNED_IN, 1]);
  });
  it.each([
    ["AUTH_URL", "https"],
    ["AUTH_URL", "http"],
    ["x-forwarded-proto", "https"],
    ["x-forwarded-proto", "http"],
  ])("acts for the cookie Auth.js reads when %s says %s", async (source, protocol) => {
    vi.stubEnv("AUTH_URL", source === "AUTH_URL" ? BASE.replace("https", protocol) : undefined);
    // Opposite to AUTH_URL when both are there, because AUTH_URL decides.
    const other = protocol === "https" ? "http" : "https";
    headers.set("host", new URL(BASE).host);
    headers.set("x-forwarded-proto", source === "AUTH_URL" ? other : protocol);
    const [read, unread] = protocol === "https" ? ["secure", "plain"] : ["plain", "secure"];
    const expires = "2099-01-01 00:00:00.000";
    for (const [sessionToken, userId] of [
      [read, "member"],
      ["elsewhere", "member"],
      [unread, "other"],
    ])
      db.sessions.set(String(sessionToken), { sessionToken, userId, expires });
    const sent: Jar = new Map([
      [SESSION, "secure"],
      ["authjs.session-token", "plain"],
    ]);
    try {
      expect(await disconnect(sent)).toEqual({ status: "disconnected" });
    } finally {
      headers.delete("host");
      headers.delete("x-forwarded-proto");
    }
    expect([...db.sessions.keys()]).toEqual([read, unread]);
    expect(fieldsOf("member")).toHaveProperty("githubDisconnectedAt");
    expect(fieldsOf("other")).toEqual({});
  });
  it("deletes one link after another, and sends nothing more after a failure", async () => {
    for (const id of [GITHUB_ID, GITHUB_ID + 1, GITHUB_ID + 2]) seedLink("member", id);
    const jar: Jar = new Map();
    await signIn(jar);
    db.sql.length = 0;
    db.during = async (sql) => {
      if (sql === Q.deleteGithubLink) throw new Error("synthetic lost statement");
    };
    await disconnect(jar).catch(() => {});
    expect(db.sql.filter((sql) => sql === Q.deleteGithubLink)).toHaveLength(1);
    expect(db.sql.at(-1)).toBe(Q.deleteGithubLink);
    expect(db.accounts.filter(({ userId }) => userId === "member")).toHaveLength(3);
  });
  it("needs a signed-in member, and never acts for another", async () => {
    seedLink("member");
    expect(await disconnect(new Map())).toEqual({ status: "unauthorized" });
    const { disconnectMemberGithub } = await import("../../src/server/login-only-github");
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    const ask = async (actorUserId: string | null, emailSignInAvailable: boolean) =>
      withLoginOnlyRequestPhase(async () =>
        disconnectMemberGithub({
          actorUserId,
          profileUserId: "member",
          emailSignInAvailable,
          sessionToken: "synthetic",
        }),
      );
    await expect(ask("other", true)).rejects.toThrow();
    await expect(ask(null, true)).rejects.toThrow();
    // Without email links it would lock them out.
    expect(await ask("member", false)).toEqual({ status: "last-sign-in-method" });
    expect(db.sql).toEqual([]);
  });
});

describe("with either GitHub setting missing", () => {
  it.each(["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"])("%s: email links only", async (name) => {
    vi.stubEnv(name, undefined);
    expect(Object.keys(await (await request(new Map(), "providers")).json())).toEqual(["postmark"]);
    const { isGithubAuthConfigured, isGithubConnectAvailable } =
      await import("../../src/coursebuilder/auth-config");
    expect([isGithubAuthConfigured(), isGithubConnectAvailable()]).toEqual([false, false]);
    const callback = await request(new Map(), `callback/github?code=${CODE}`);
    expect(callback.headers.get("location")).toBe(`${BASE}/login`);
    expect(db.sql).toEqual([]);
  });
});

describe("pages", () => {
  it("the login button starts a sign-in, and connecting from the profile stays off", async () => {
    const { isGithubAuthConfigured, isGithubConnectAvailable } =
      await import("../../src/coursebuilder/auth-config");
    expect([isGithubAuthConfigured(), isGithubConnectAvailable()]).toEqual([true, false]);
    const { signIn: start } = await import("../../src/server/auth");
    const url: unknown = await start("github", { redirectTo: "/profile", redirect: false });
    const authorize = new URL(String(url));
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authorize.searchParams.get("state")).toBeTruthy();
    expect(db.sql).toEqual([]);
  });
  it("says what happened in the approved words", async () => {
    const React = await import("react");
    vi.stubGlobal("React", React);
    const { LoginErrorAlert } = await import("../../src/app/login/login-error");
    const render = (location: string) =>
      renderToStaticMarkup(
        React.createElement(LoginErrorAlert, {
          error: new URL(location).searchParams.get("error") ?? undefined,
        }),
      );
    const text = (location: string) =>
      render(location)
        .replace(/<[^>]*>/g, "")
        .replaceAll("&#x27;", "'");
    expect(text(NO_MEMBER)).toBe(
      "We couldn't find an egghead account for that GitHub account. Try an email link with the address you signed up with, or write to support@egghead.io.",
    );
    expect(render(NO_MEMBER)).toContain('href="mailto:support@egghead.io"');
    expect(text(UNFINISHED)).toBe("GitHub sign-in didn't finish. Try again, or use an email link.");
    expect(text(UNVERIFIED)).toContain("no verified email address");
    expect(render(`${BASE}/login?error=Configuration`)).toBe("");
  });
});

describe("the GitHub box on the profile page", () => {
  const TURN_OFF =
    "stops GitHub sign-in and signs you out everywhere else. You can still sign in with an email link. To turn GitHub back on, you’ll need to email support@egghead.io.";
  it.each([
    ["connected", true, true, `GitHubConnectedDisconnectDisconnecting ${TURN_OFF}`],
    ["connected", false, true, `GitHubConnectedDisconnectDisconnecting ${TURN_OFF}`],
    [
      "not-connected",
      true,
      true,
      `GitHubNot connectedTurn offGitHub can still sign you in if your GitHub account uses your egghead email address.Turning it off ${TURN_OFF}`,
    ],
    [
      "not-connected",
      false,
      true,
      "GitHubNot connectedSigning in with GitHub isn’t available right now.",
    ],
    [
      "disconnected",
      true,
      true,
      "GitHubDisconnectedGitHub is disconnected. You can sign in with an email link.Want to use GitHub again? Email support@egghead.io from your egghead email address and tell us your GitHub username.",
    ],
    [
      "connected",
      true,
      false,
      "GitHubConnectedDisconnectGitHub is your only way to sign in right now, so you can’t disconnect it yet.",
    ],
    [
      "connected",
      false,
      false,
      "GitHubConnectedDisconnectSigning in with GitHub isn’t available right now.",
    ],
    [
      "disconnected",
      true,
      false,
      "GitHubDisconnectedGitHub is disconnected.Want to use GitHub again? Email support@egghead.io from your egghead email address and tell us your GitHub username.",
    ],
  ] as const)(
    "%s (GitHub on: %s, email on: %s)",
    async (state, githubSignInOn, emailSignInAvailable, expected) => {
      const React = await import("react");
      vi.stubGlobal("React", React);
      const { MemberGithubControl } = await import("../../src/app/profile/member-github-control");
      const html = renderToStaticMarkup(
        React.createElement(MemberGithubControl, { state, githubSignInOn, emailSignInAvailable }),
      );
      expect(html.replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'")).toBe(expected);
      expect(html.includes('disabled=""')).toBe(!emailSignInAvailable && state !== "disconnected");
    },
  );
});

describe("beta keeps its own GitHub sign-in", () => {
  beforeEach(() => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  });
  it("links a matched member", async () => {
    const jar: Jar = new Map();
    const { authorize, location } = await signIn(jar);
    expect([...authorize.searchParams.keys()].toSorted()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(location).toBe(`${BASE}/profile`);
    expect(await sessionUser(jar)).toBe("member");
    expect(db.accounts).toEqual([
      {
        userId: "member",
        type: "oauth",
        provider: "github",
        providerAccountId: String(GITHUB_ID),
      },
    ]);
  });
  it("signs in a linked member whose GitHub address is another member's", async () => {
    seedLink("member");
    github.emails = verified(OTHER);
    const jar: Jar = new Map();
    expect((await signIn(jar)).location).toBe(`${BASE}/profile`);
    expect(await sessionUser(jar)).toBe("member");
    expect(db.accounts).toHaveLength(1);
  });
  it.each([
    ["unknown", verified(UNKNOWN), "AccessDenied"],
    ["second address only", verified(UNKNOWN, MEMBER), "AccessDenied"],
    ["unverified", [{ email: MEMBER, primary: true, verified: false }], "AccessDenied"],
  ])("refuses %s as before", async (_kind, emails, error) => {
    github.emails = emails;
    const jar: Jar = new Map();
    expect((await signIn(jar)).location).toBe(`${BASE}/login?error=${error}`);
    expect(await sessionUser(jar)).toBeNull();
    expect(db.accounts).toEqual([]);
  });
  it("counts a failed email request as no verified address", async () => {
    github.down = "emails";
    expect((await signIn()).location).toBe(`${BASE}/login?error=AccessDenied`);
  });
  it("answers a GitHub outage with its own code", async () => {
    github.down = "user";
    expect((await signIn()).location).toBe(`${BASE}/login?error=Configuration`);
  });
  it("still offers the connection from the profile", async () => {
    const config: object = await import("../../src/coursebuilder/auth-config");
    const available: unknown = Reflect.get(config, "isGithubConnectAvailable");
    expect(typeof available === "function" ? available() : null).toBe(true);
  });
});
