import type { NextAuthConfig } from "next-auth";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { ResponseCookie } from "next/dist/compiled/@edge-runtime/cookies";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { LOGIN_ONLY_RESPONSE_FLOOR_MS } from "../../src/coursebuilder/login-only-response-floor";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import type { ConsumedSignupLink } from "../../src/server/login-only-token";
import { linkCodeIn } from "../../src/signup/link-code";
import { sealedAddressIn } from "../../src/signup/sealed-address";
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import type { SignupRoute } from "../../src/signup/signup-route";

// Only platform context, SQL transport and outgoing HTTP are replaced. Auth.js,
// the assembled providers, both storage guards and application routes are real.
const fixture = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  tokens: new Map<string, Record<string, unknown>>(),
  // The link limit's markers, apart from the tokens: several share an
  // identifier, so each is kept under the table's own (identifier, token) key.
  marks: new Map<string, { identifier: string; token: string; expires: Date }>(),
  failMarks: false,
  /** In use right now. */
  connections: 0,
  sessions: new Map<string, Record<string, unknown>>(),
  suppressed: new Set<string>(),
  sql: new Array<{
    sql: string;
    values: readonly unknown[];
    reader: boolean;
    deferredPool: boolean;
  }>(),
  cookies: new Map<string, string>(),
  responseHeaders: new Headers(),
  headers: new Headers({ host: "login-canary.example.test", "x-forwarded-proto": "https" }),
  headersError: null as Error | null,
  failSql: false,
  failOn: (_sql: string): boolean => false,
  failTokenInsert: false,
  failBindingInsert: false,
  disappearOnConsume: false,
  pools: new Array<{
    user?: string;
    database?: string;
    connectionLimit?: number;
    queueLimit?: number;
  }>(),
  staleReader: false,
  afterTasks: new Array<() => Promise<void>>(),
  failAfterSchedule: false,
  providerDelayMs: 0,
  dbDelayMs: 0,
  tokenGate: Promise.resolve(),
  onTokenInsert: () => {},
  deferredReadGate: Promise.resolve(),
  onDeferredUserRead: () => {},
  stallDeferredUserRead: false,
  foregroundReadGate: Promise.resolve(),
  requestReadGate: Promise.resolve(),
  teamWrites: false,
}));
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));
vi.mock("next/server", async (importOriginal) => {
  const { AsyncLocalStorage: NativeAsyncLocalStorage } = await import("node:async_hooks");
  vi.stubGlobal("AsyncLocalStorage", NativeAsyncLocalStorage);
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    after: (task: () => Promise<void>) => {
      if (fixture.failAfterSchedule) throw new Error(`${MEMBER} ${LINK_MATERIAL}`);
      fixture.afterTasks.push(task);
    },
    connection: async () => {},
  };
});
// Team writes are closed in production today; invitee tests open them alone.
vi.mock("../../src/subscriptions/write-policy", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/subscriptions/write-policy")>();
  return {
    ...original,
    teamWritesAllowed: () => fixture.teamWrites || original.teamWritesAllowed(),
  };
});
vi.mock("next/headers", () => ({
  headers: async () => {
    if (fixture.headersError) throw fixture.headersError;
    return fixture.headers;
  },
  cookies: async () => {
    const { ResponseCookies } = await import("next/dist/compiled/@edge-runtime/cookies");
    const jar = new ResponseCookies(fixture.responseHeaders);
    return {
      getAll: () => [...fixture.cookies].map(([name, value]) => ({ name, value })),
      get: (name: string) => {
        const value = fixture.cookies.get(name);
        return value === undefined ? undefined : { name, value };
      },
      set: (name: string, value: string, options: Partial<ResponseCookie>) => {
        fixture.cookies.set(name, value);
        jar.set(name, value, options);
      },
    };
  },
}));
vi.mock("mysql2/promise", () => ({
  default: {
    createPool: (options: {
      user?: string;
      database?: string;
      connectionLimit?: number;
      queueLimit?: number;
    }) => {
      fixture.pools.push(options);
      const reader = options.user === "reader";
      async function query(
        input: string | { sql: string; rowsAsArray?: boolean },
        values: readonly unknown[] = [],
      ) {
        const sql = typeof input === "string" ? input : input.sql;
        const deferredPool = options.connectionLimit !== undefined;
        fixture.sql.push({ sql, values, reader, deferredPool });
        if (values[0] === "delayed-phase-probe") await fixture.foregroundReadGate;
        if (!deferredPool) await fixture.requestReadGate;
        if (fixture.stallDeferredUserRead && sql.includes("from `egghead_User`")) {
          const { isLoginOnlyDeferredExecution } =
            await import("../../src/coursebuilder/login-only-deferred-work");
          if (isLoginOnlyDeferredExecution()) {
            fixture.onDeferredUserRead();
            await fixture.deferredReadGate;
          }
        }
        await dbLatency();
        if (fixture.failSql || fixture.failOn(sql))
          throw new Error(`synthetic SQL failure ${MEMBER} ${LINK_MATERIAL}`);
        if (reader && !/^select /i.test(sql)) throw new Error("Reader cannot write");
        let rows: Array<Record<string, unknown>> = [];
        const [identifier, slot, at] = values;
        if (
          typeof identifier === "string" &&
          /-li(?:nk|ft)-send:|^old-account-(?:send|site):/.test(identifier)
        ) {
          if (fixture.failMarks) throw new Error(`${MEMBER} ${LINK_MATERIAL}`);
          const key = `${identifier} ${String(slot)}`;
          if (sql.startsWith("select "))
            return [
              [...fixture.marks.values()]
                .filter((mark) => mark.identifier === identifier)
                .map((mark) => ({
                  token: mark.token,
                  expires: mark.expires.toISOString().replace("T", " ").replace("Z", ""),
                })),
              [],
            ];
          if (typeof slot !== "string" || !(at instanceof Date)) throw new Error("Not a marker");
          const held = fixture.marks.get(key);
          if (sql.startsWith("delete ")) {
            // Given back by its exact expiry, or cleared once it's over.
            const gone = sql.includes("`expires` <= ?")
              ? held && held.expires <= at
              : held?.expires.getTime() === at.getTime();
            if (gone) fixture.marks.delete(key);
          } else if (held) throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
          else fixture.marks.set(key, { identifier, token: slot, expires: at });
          return [{ affectedRows: 1 }, []];
        }
        if (sql.includes("from `egghead_ErasureSuppression`")) {
          if (!(reader && fixture.staleReader) && fixture.suppressed.has(String(values[0])))
            rows = [{ hmac: values[0] }];
        } else if (sql.includes("from `egghead_User`")) {
          rows = [...fixture.users.values()].filter((user) =>
            sql.includes("where `egghead_User`.`email`")
              ? user["email"] === values[0] || user["alsoFoundAs"] === values[0]
              : user["id"] === values[0],
          );
        } else if (sql.startsWith("update `egghead_User`")) {
          const user = fixture.users.get(String(values[0]));
          if (user) user["emailVerified"] = values[1];
          return [{ affectedRows: user ? 1 : 0 }, []];
        } else if (sql.startsWith("insert into `egghead_VerificationToken`")) {
          fixture.onTokenInsert();
          await fixture.tokenGate;
          if (
            fixture.failTokenInsert ||
            (fixture.failBindingInsert && String(values[0]).startsWith("login-only-user:"))
          )
            throw new Error(`${MEMBER} ${LINK_MATERIAL}`);
          fixture.tokens.set(String(values[0]), {
            identifier: values[0],
            token: values[1],
            expires:
              values[2] instanceof Date
                ? values[2].toISOString().replace("T", " ").replace("Z", "")
                : values[2],
            createdAt: new Date(),
          });
          return [{ affectedRows: 1 }, []];
        } else if (sql.startsWith("select ") && sql.includes("from `egghead_VerificationToken`")) {
          const token = fixture.tokens.get(String(values[0]));
          if (token && (values.length === 1 || token["token"] === values[1])) rows = [token];
        } else if (sql.startsWith("delete from `egghead_VerificationToken`")) {
          // deleteExpiredToken removes a marker only once it has expired.
          const held = fixture.tokens.get(String(values[0]));
          const cutoff = values[2];
          if (
            sql.includes("`expires` <= ?") &&
            held &&
            cutoff instanceof Date &&
            new Date(`${String(held["expires"]).replace(" ", "T")}Z`).getTime() > cutoff.getTime()
          )
            return [{ affectedRows: 0 }, []];
          fixture.tokens.delete(String(values[0]));
          if (fixture.disappearOnConsume) fixture.users.clear();
          return [{ affectedRows: 1 }, []];
        } else if (sql.startsWith("insert into `egghead_Session`")) {
          fixture.sessions.set(String(values[0]), {
            sessionToken: values[0],
            userId: values[1],
            expires: values[2],
          });
          return [{ affectedRows: 1 }, []];
        } else if (sql.startsWith("update `egghead_Session`")) {
          const session = fixture.sessions.get(String(values.at(-1)));
          if (session) session["expires"] = values[0];
          return [{ affectedRows: session ? 1 : 0 }, []];
        } else if (sql.startsWith("delete from `egghead_Session`")) {
          fixture.sessions.delete(String(values[0]));
          return [{ affectedRows: 1 }, []];
        } else if (sql.includes("from `egghead_Session`")) {
          const session = fixture.sessions.get(String(values[0]));
          const user = session && fixture.users.get(String(session["userId"]));
          rows = session ? [{ ...session, ...(sql.includes("join") ? user : {}) }] : [];
        } else {
          throw new Error("Unexpected synthetic SQL shape");
        }
        if (typeof input === "string" || !input.rowsAsArray) return [rows, []];
        const projection = sql.slice(7, sql.indexOf(" from "));
        return [
          rows.map((row) =>
            projection.split(", ").map((column) => {
              const key = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1];
              const value = key ? row[key] : null;
              return value instanceof Date
                ? value.toISOString().replace("T", " ").replace("Z", "")
                : value;
            }),
          ),
          [],
        ];
      }
      return {
        query,
        execute: query,
        end: async () => {},
        pool: { on: () => {} },
        getConnection: async () => {
          fixture.connections += 1;
          await dbLatency();
          const saved = new Map(fixture.tokens);
          return {
            query,
            execute: query,
            beginTransaction: dbLatency,
            commit: dbLatency,
            rollback: async () => {
              fixture.tokens.clear();
              for (const [key, value] of saved) fixture.tokens.set(key, value);
            },
            release: () => {
              fixture.connections -= 1;
            },
            destroy: () => {},
          };
        },
      };
    },
  },
}));

const BASE = "https://login-canary.example.test";
const MEMBER = "existing-canary@example.test";
const UNKNOWN = "unknown-canary@example.test";
const KEY = "synthetic-login-canary-suppression";
const LINK_MATERIAL = "synthetic-private-token-material";
const sent: string[] = [];
const logs: unknown[][] = [];
let providerFails = false;
/** Postmark's hold on an address: what it answers to a send, and to a lift. After a lift it
 * still refuses `more` sends, as the real one does for a while. */
let hold:
  | { asked: string[]; held: boolean; lift: "Deleted" | "Failed" | "none"; more?: number }
  | undefined;

beforeEach(async () => {
  vi.resetModules();
  fixture.users.clear();
  fixture.tokens.clear();
  fixture.marks.clear();
  fixture.failMarks = false;
  fixture.sessions.clear();
  fixture.suppressed.clear();
  fixture.sql.length = 0;
  fixture.cookies.clear();
  fixture.responseHeaders.delete("set-cookie");
  fixture.headers.delete("cookie");
  fixture.headersError = null;
  fixture.failSql = false;
  fixture.failOn = () => false;
  fixture.failTokenInsert = false;
  fixture.failBindingInsert = false;
  fixture.disappearOnConsume = false;
  fixture.pools.length = 0;
  fixture.staleReader = false;
  fixture.afterTasks.length = 0;
  fixture.failAfterSchedule = false;
  fixture.providerDelayMs = 0;
  fixture.dbDelayMs = 0;
  fixture.tokenGate = Promise.resolve();
  fixture.onTokenInsert = () => {};
  fixture.deferredReadGate = Promise.resolve();
  fixture.onDeferredUserRead = () => {};
  fixture.stallDeferredUserRead = false;
  fixture.foregroundReadGate = Promise.resolve();
  fixture.requestReadGate = Promise.resolve();
  fixture.teamWrites = false;
  sent.length = 0;
  logs.length = 0;
  providerFails = false;
  fixture.users.set("existing", {
    id: "existing",
    name: "Synthetic",
    role: "user",
    email: MEMBER,
    fields: "{}",
    emailVerified: null,
    image: null,
    createdAt: "2026-12-01 00:00:00",
  });
  for (const [name, value] of Object.entries({
    EGGHEAD_RUNTIME: "production",
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    DATABASE_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
    AUTH_DATABASE_URL: "mysql://auth:synthetic@aws.connect.psdb.cloud/egghead",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY,
    AUTH_SECRET: "synthetic-login-canary-secret",
    AUTH_URL: BASE,
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.test",
    SEND_EMAILS: "true",
    GITHUB_CLIENT_ID: "synthetic-github",
    GITHUB_CLIENT_SECRET: "synthetic-github-secret",
    CREATE_USER_ON_LOGIN: "true",
    EGGHEAD_ERASURE_BLOCK_REGISTRATION: "false",
  }))
    vi.stubEnv(name, value);
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  hold = undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (
      hold &&
      url === "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete"
    ) {
      hold.asked.push("lift");
      if (hold.lift === "none") throw new Error(`${MEMBER} ${LINK_MATERIAL}`);
      if (hold.lift === "Deleted") hold.held = false;
      return Response.json({ Suppressions: [{ EmailAddress: MEMBER, Status: hold.lift }] });
    }
    if (url !== "https://api.postmarkapp.com/email") throw new Error("Unexpected network");
    hold?.asked.push("send");
    const refuses = hold !== undefined && (hold.held || (hold.more ?? 0) > 0);
    if (hold && !hold.held && hold.more) hold.more -= 1;
    if (refuses)
      return Response.json(
        { ErrorCode: 406, Message: `Found inactive addresses: ${MEMBER}.` },
        { status: 422 },
      );
    if (fixture.providerDelayMs)
      await new Promise((resolve) => setTimeout(resolve, fixture.providerDelayMs));
    if (providerFails) throw new Error(`${MEMBER} ${LINK_MATERIAL}`);
    if (typeof init?.body !== "string") throw new Error("Missing synthetic mail body");
    const body: unknown = JSON.parse(init.body);
    const text = typeof body === "object" && body ? Reflect.get(body, "TextBody") : null;
    if (typeof text !== "string") throw new Error("Missing synthetic text");
    const link = text.match(
      /https:\/\/login-canary\.example\.test\/(?:api\/auth\/callback\/postmark\?|signin\/link\?|team\/invite\/)[^\s<>]+/,
    )?.[0];
    if (!link) throw new Error("Missing synthetic sign-in link");
    sent.push(link.replaceAll("&amp;", "&"));
    return Response.json({ MessageID: "synthetic" });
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

async function dbLatency() {
  if (fixture.dbDelayMs) await new Promise((resolve) => setTimeout(resolve, fixture.dbDelayMs));
}
function percentile(values: number[], quantile: number) {
  const sorted = values.toSorted((a, b) => a - b);
  const result = sorted[Math.ceil(quantile * sorted.length) - 1];
  if (result === undefined) throw new Error("Missing timing samples");
  return result;
}
function median(values: number[]) {
  expect(values).toHaveLength(30);
  const sorted = values.toSorted((a, b) => a - b);
  const left = sorted[14];
  const right = sorted[15];
  if (left === undefined || right === undefined) throw new Error("Missing timing samples");
  return (left + right) / 2;
}
async function flushAfter() {
  await Promise.all(fixture.afterTasks.splice(0).map((task) => task()));
}
/** The same, with the waits after a lift on a made-up clock. It stands still while there is
 * work to do, however slow the machine is, and then goes straight to the end of the wait. */
async function flushAfterLift() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    let done = false;
    const work = flushAfter().finally(() => {
      done = true;
    });
    const pass = async (): Promise<void> => {
      await new Promise((resolve) => setImmediate(resolve));
      if (done) return;
      // A connection in use has a timer too: its time limit.
      if (fixture.connections === 0 && vi.getTimerCount() > 0)
        await vi.advanceTimersToNextTimerAsync();
      return pass();
    };
    await pass();
    await work;
  } finally {
    vi.useRealTimers();
  }
}
async function request(
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: URLSearchParams | ReadableStream<Uint8Array>;
    signal?: AbortSignal;
    flushAfter?: boolean;
    nativeRequest?: boolean;
  } = {},
): Promise<Response> {
  const { NextRequest } = await import("next/server");
  const route = await import("../../src/app/api/auth/[...nextauth]/route");
  const cookie = [...fixture.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  const RequestClass = options.nativeRequest ? Request : NextRequest;
  const req = new RequestClass(path.startsWith("https:") ? path : `${BASE}/api/auth/${path}`, {
    method: options.method ?? "GET",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...options.headers },
    ...(options.body ? { body: options.body } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // Production Next wraps a real native Request. Accessors must use the
  // native receiver, while passing the proxy itself to Request trips #state.
  const input = options.nativeRequest
    ? new Proxy(req, { get: (target, key) => Reflect.get(target, key, target) })
    : req;
  const result: unknown = await Reflect.apply(
    options.method === "POST" ? route.POST : route.GET,
    undefined,
    [input],
  );
  if (!(result instanceof Response)) throw new Error("Expected route response");
  const res = result;
  // Assert the exported route wrapper's FINAL response, not raw Auth.js.
  // Covers every request in this suite, including admission/body errors,
  // successful callbacks, cookie-setting replies, redirects and replay.
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("pragma")).toBe("no-cache");
  for (const header of res.headers.getSetCookie()) {
    const first = header.split(";")[0];
    const index = first?.indexOf("=") ?? -1;
    if (first && index > 0) fixture.cookies.set(first.slice(0, index), first.slice(index + 1));
  }
  if (options.flushAfter !== false) await flushAfter();
  // An emailed link's first request sends the browser back once. Do as it does.
  const again = res.status === 307 ? res.headers.get("location") : null;
  if (again && /[?&]again=/.test(req.url)) throw new Error("Sent back twice");
  return again ? request(new URL(again, req.url).href, options) : res;
}
async function signIn(email: string, runAfter = true) {
  const csrf: unknown = await (await request("csrf")).json();
  const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof token !== "string") throw new Error("Missing real CSRF");
  return request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email, csrfToken: token, callbackUrl: `${BASE}/profile` }),
    flushAfter: runAfter,
  });
}
function capturedLink() {
  const link = sent.at(-1);
  if (!link) throw new Error("No synthetic link");
  return link;
}
function assertPrivateLogs() {
  const output = inspect(logs, { depth: 8 });
  for (const value of [
    MEMBER,
    UNKNOWN,
    LINK_MATERIAL,
    ...sent,
    ...sent.map((url) => new URL(url).searchParams.get("token") ?? LINK_MATERIAL),
  ])
    expect(output).not.toContain(value);
  expect(output).not.toContain("/callback/postmark?");
}
/** The whole line for a sign-in request that sent no email. */
function notSent(reason: "no_account" | "blocked" | "limit") {
  return [`{"event":"auth.signin_email_not_sent","reason":"${reason}"}`];
}
async function noSession() {
  expect(await (await request("session")).json()).toBeNull();
  expect(fixture.sessions.size).toBe(0);
}

it("unexpected route errors log only fixed class, code and reason", async () => {
  const reader = await import("../../src/coursebuilder/login-only-request-body");
  vi.spyOn(reader, "readLoginOnlyRequest").mockRejectedValueOnce(
    Object.assign(new TypeError("private recipient secret https://private.example.test"), {
      code: "private-code-recipient",
    }),
  );
  const response = await request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email: MEMBER }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Sign-in unavailable" });
  expect(inspect(logs)).toContain("Login-only request refused");
  expect(inspect(logs)).toContain("TypeError");
  expect(inspect(logs)).toContain("unclassified");
  expect(inspect(logs)).toContain("request-body");
  expect(inspect(logs)).not.toContain("private recipient");
  expect(inspect(logs)).not.toContain("private.example.test");
  expect(inspect(logs)).not.toContain("private-code-recipient");
  assertPrivateLogs();
});

it("a throwing error-code getter still cancels work and emits one bounded refusal", async () => {
  const reader = await import("../../src/coursebuilder/login-only-request-body");
  const failure = Object.defineProperty(new Error("private error"), "code", {
    get() {
      throw new Error("private getter failure");
    },
  });
  vi.spyOn(reader, "readLoginOnlyRequest").mockRejectedValueOnce(failure);
  const response = await request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email: MEMBER }),
    flushAfter: false,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Sign-in unavailable" });
  expect(logs).toEqual([
    [
      "[auth] Login-only request refused",
      {
        class: "unknown",
        code: "unknown",
        reason: "request-body",
      },
    ],
  ]);
  expect(fixture.afterTasks).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
  assertPrivateLogs();
});

it("a mismatched incoming length is replaced by the actual buffered byte count", async () => {
  const { readLoginOnlyRequest } = await import("../../src/coursebuilder/login-only-request-body");
  const original = new Request(`${BASE}/api/auth/signin/postmark`, {
    method: "POST",
    headers: { "content-length": "999" },
    body: "email=value",
  });
  const rebuilt = await readLoginOnlyRequest(original);
  expect(rebuilt.headers.get("content-length")).toBe("11");
  expect(await rebuilt.text()).toBe("email=value");
});

it("native proxy reconstruction preserves every header and the live original abort signal", async () => {
  const { readLoginOnlyRequest } = await import("../../src/coursebuilder/login-only-request-body");
  const controller = new AbortController();
  const original = new Request(`${BASE}/api/auth/signin/postmark`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": "11",
      cookie: "synthetic=fixture",
      host: "internal.example.test",
      "x-forwarded-host": "production-wiring.example.test",
      "x-forwarded-proto": "https",
      "x-fixture-header": "unchanged",
    },
    body: "email=value",
    signal: controller.signal,
  });
  const input = new Proxy(original, { get: (target, key) => Reflect.get(target, key, target) });
  const rebuilt = await readLoginOnlyRequest(input);
  expect([...rebuilt.headers]).toEqual([...original.headers]);
  expect(rebuilt.method).toBe("POST");
  expect(rebuilt.url).toBe(original.url);
  expect(await rebuilt.text()).toBe("email=value");
  expect(rebuilt.signal.aborted).toBe(false);
  controller.abort();
  expect(rebuilt.signal.aborted).toBe(true);
});

it.each(["member", "unknown", "suppressed", "erased"])(
  "%s: native Node Request proxy preserves real CSRF through the final POST route",
  async (identity) => {
    if (identity === "erased") fixture.users.clear();
    if (identity === "suppressed" || identity === "erased")
      fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    const email = identity === "unknown" ? UNKNOWN : MEMBER;
    const csrf: unknown = await (await request("csrf")).json();
    const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
    if (typeof token !== "string") throw new Error("Missing real CSRF");
    const response = await request("signin/postmark", {
      method: "POST",
      nativeRequest: true,
      body: new URLSearchParams({ email, csrfToken: token, callbackUrl: `${BASE}/profile` }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${BASE}/api/auth/verify-request?provider=postmark&type=email`,
    );
    expect(sent).toHaveLength(identity === "member" ? 1 : 0);
    assertPrivateLogs();
  },
);

it.each(["GET", "POST"] as const)(
  "%s: final wrapper overrides public policy and preserves immutable redirects and separate cookies",
  async (method) => {
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
    const auth = await import("../../src/server/auth");
    const { NextRequest } = await import("next/server");
    const route = await import("../../src/app/api/auth/[...nextauth]/route");
    const cookies = new Headers({
      "Cache-Control": "public, max-age=3600",
      Location: "/unchanged",
    });
    cookies.append("Set-Cookie", "first=one; HttpOnly; Path=/");
    cookies.append("Set-Cookie", "second=two; Secure; Path=/");
    await [
      new Response("unchanged body", { status: 200, headers: cookies }),
      Response.redirect(`${BASE}/unchanged`, 302),
      Response.json({ error: "unchanged" }, { status: 400 }),
      new Response(null, { status: 500 }),
    ].reduce(async (previous, raw) => {
      await previous;
      const expectedCookies = raw.headers.getSetCookie();
      const expectedLocation = raw.headers.get("location");
      const expectedBody = await raw.clone().text();
      vi.spyOn(auth, method).mockResolvedValue(raw);
      const response = await route[method](new NextRequest(`${BASE}/api/auth/csrf`, { method }));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
      expect(response.status).toBe(raw.status);
      expect(response.headers.get("location")).toBe(expectedLocation);
      expect(response.headers.getSetCookie()).toEqual(expectedCookies);
      expect(await response.text()).toBe(expectedBody);
    }, Promise.resolve());
  },
);

it.each(["member", "unknown", "suppressed", "erased"])(
  "%s: every anonymous auth path and sign-in response is no-store at the final wrapper",
  async (identity) => {
    if (identity === "erased") fixture.users.clear();
    if (identity === "suppressed" || identity === "erased")
      fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    const email = identity === "unknown" ? UNKNOWN : MEMBER;
    await [
      "csrf",
      "providers",
      "session",
      "signin",
      "signout",
      "verify-request",
      "signin/postmark",
      "signin/github",
      "callback/github?code=synthetic",
      `callback/postmark?email=${encodeURIComponent(email)}&token=invalid`,
      "error?error=Verification",
    ].reduce(async (previous, path) => {
      await previous;
      fixture.cookies.clear();
      const response = await request(path);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
      if (path === "csrf") expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
      if (path.startsWith("callback/postmark") || path.startsWith("error?")) {
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBeTruthy();
      }
    }, Promise.resolve());
    fixture.cookies.clear();
    const missingCsrf = await request("signin/postmark", {
      method: "POST",
      body: new URLSearchParams({ email, callbackUrl: `${BASE}/profile` }),
    });
    // Auth.js locally redirects MissingCSRF; the deployed fenced error can
    // instead be 400. The cache guarantee is asserted on the final response.
    expect(missingCsrf.status).toBe(302);
    const signInResponse = await signIn(email);
    expect(signInResponse.status).toBe(302);
    expect(signInResponse.headers.get("cache-control")).toBe("no-store");
    if (identity === "member") {
      const callback = await request(capturedLink());
      expect(callback.status).toBe(302);
      expect(callback.headers.getSetCookie().length).toBeGreaterThan(0);
      expect(await (await request("session")).json()).not.toBeNull();
    } else {
      expect(fixture.tokens.size).toBe(0);
      expect(sent).toHaveLength(0);
    }
    assertPrivateLogs();
  },
);

it.each(["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "POSTMARK_API_KEY", "AUTH_SECRET"])(
  "without %s, sign-in refuses with one fixed alert line and no value",
  async (name) => {
    const { requireConstrainedAuth } = await import("../../src/coursebuilder/login-only-canary");
    expect(requireConstrainedAuth).not.toThrow();
    expect(logs).toEqual([]);
    vi.stubEnv(name, undefined);
    expect(requireConstrainedAuth).toThrow("Login-only sign-in configuration is incomplete");
    expect(logs).toEqual([
      ["[auth] Login-only sign-in configuration is incomplete alert=login-only-config-incomplete"],
    ]);
  },
);

it.each(["AUTH_SECRET", "POSTMARK_API_KEY"])(
  "through the form, without %s the refusal still writes the alert line",
  async (name) => {
    vi.stubEnv(name, undefined);
    await expect(ownForm(MEMBER)).rejects.toThrow("Login-only sign-in configuration is incomplete");
    expect(logs).toContainEqual([
      "[auth] Login-only sign-in configuration is incomplete alert=login-only-config-incomplete",
    ]);
    expect(sent).toEqual([]);
  },
);

it("without the content database URL, sign-in refuses with a fixed alert line and nothing of the URLs", async () => {
  const { requireConstrainedAuth } = await import("../../src/coursebuilder/login-only-canary");
  vi.stubEnv("DATABASE_URL", undefined);
  expect(requireConstrainedAuth).toThrow("separate identity on the content database");
  expect(logs).toEqual([
    ["[auth] Login-only auth database target is invalid alert=login-only-database-target-invalid"],
  ]);
  const written = JSON.stringify(logs);
  for (const part of ["psdb", "synthetic", "auth:", "egghead"]) expect(written).not.toContain(part);
});

it("assembled canary exposes only magic links without GitHub credentials", async () => {
  vi.stubEnv("GITHUB_CLIENT_SECRET", undefined);
  expect(Object.keys(await (await request("providers")).json())).toEqual(["postmark"]);
  await request("signin/github");
  await request("callback/github?code=synthetic");
  expect(sent).toEqual([]);
  await noSession();
  assertPrivateLogs();
});
describe("a provider this site doesn't have", () => {
  const UNKNOWN_PATHS = [
    "signin/google",
    "signin/google/",
    "signin//google",
    "signin/GitHub",
    "signin/%67ithub",
    "signin/%",
    "signin/google?error=OAuthSignin&callbackUrl=https%3A%2F%2Felsewhere.example.test",
    "callback/google?code=synthetic&state=synthetic",
    "callback/email?token=synthetic&email=member%40example.test",
    "callback/POSTMARK?token=synthetic&email=member%40example.test",
  ];
  async function expectLoginPage(paths: string[]) {
    const body = new URLSearchParams({ callbackUrl: "https://elsewhere.example.test/" });
    await paths.reduce(async (previous, path) => {
      await previous;
      await [{}, { method: "POST", body }].reduce(async (before, options) => {
        await before;
        const response = await request(path, options);
        expect([path, response.status]).toEqual([path, 302]);
        expect(response.headers.get("location")).toBe(`${BASE}/login`);
        const mode = { ...options, headers: { "X-Auth-Return-Redirect": "1" } };
        expect(await (await request(path, mode)).json()).toEqual({ url: `${BASE}/login` });
      }, Promise.resolve());
    }, Promise.resolve());
    expect(logs).toEqual([]);
    expect(fixture.sql).toEqual([]);
    expect(sent).toEqual([]);
  }

  it("goes to the login page with no error, no log line and no SQL", async () => {
    await expectLoginPage(UNKNOWN_PATHS);
  });

  it("GitHub counts as unknown exactly while it is not configured", async () => {
    vi.stubEnv("GITHUB_CLIENT_SECRET", undefined);
    await expectLoginPage([...UNKNOWN_PATHS, "signin/github", "callback/github?code=synthetic"]);
    vi.resetModules();
    vi.stubEnv("GITHUB_CLIENT_SECRET", "synthetic-github-secret");
    const callback = await request("callback/github?code=synthetic");
    expect(callback.headers.get("location")).toMatch(/\/login\?error=/);
  });

  it("goes on to Auth.js while a broken configuration hides the names", async () => {
    vi.stubEnv("AUTH_SECRET", undefined);
    const signin = await request("signin/google");
    expect(signin.headers.get("location")).toBe(`${BASE}/login?error=Configuration`);
    expect((await request("callback/google")).status).toBe(500);
    expect(logs).not.toEqual([]);
  });

  it("answers while every sign-in place is taken", async () => {
    const { admitLoginOnlyRequest, LOGIN_ONLY_MAX_HELD_REQUESTS } =
      await import("../../src/coursebuilder/login-only-response-floor");
    const held = Array.from({ length: LOGIN_ONLY_MAX_HELD_REQUESTS }, () =>
      admitLoginOnlyRequest(),
    );
    try {
      expect((await request("signin")).status).toBe(429);
      logs.length = 0;
      await expectLoginPage(["signin/google", "callback/google"]);
    } finally {
      await Promise.all(held.map((finish) => (finish ? finish() : Promise.resolve())));
    }
  });

  it("uses the origin in AUTH_URL, never the one that was asked", async () => {
    const response = await request("https://other.example.test/api/auth/signin/google");
    expect(response.headers.get("location")).toBe(`${BASE}/login`);
  });

  it("leaves every other auth address to Auth.js", async () => {
    expect((await request("session")).status).toBe(200);
    expect((await request("csrf")).status).toBe(200);
    expect((await request("providers")).status).toBe(200);
    expect((await request("nothing/google")).status).toBe(400);
    await [
      "signin",
      "signout",
      "error",
      "verify-request",
      "webauthn-options",
      "webauthn-options/google",
    ].reduce(async (previous, path) => {
      await previous;
      const response = await request(path);
      expect([path, response.headers.get("location")]).not.toEqual([path, `${BASE}/login`]);
    }, Promise.resolve());
  });
});

/** The session as the site's own pages read it. */
async function readSession() {
  const { auth } = await import("../../src/server/auth");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  return withLoginOnlyRequestPhase(() => auth());
}

it("a broken configuration reads as signed out, never as a session", async () => {
  await signIn(MEMBER);
  await request(capturedLink());
  fixture.headers.set(
    "cookie",
    [...fixture.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
  );
  expect(await readSession()).toMatchObject({ user: { email: MEMBER } });

  vi.resetModules();
  vi.stubEnv("AUTH_SECRET", undefined);
  const broken = await request("session");
  expect(broken.status).toBe(500);
  expect(await broken.json()).toHaveProperty("message");
  // Any truthy answer here would pass a bare "is there a session" check.
  expect(await readSession()).toBeNull();
});

const DAY = 24 * 60 * 60 * 1000;
const UNREAD = "[auth] A session could not be read kind=";
/** Auth.js reports a failed write itself, as the storage's error and as the session's. */
const AUTH_JS_SAYS = ["AdapterError", "SessionTokenError"].map(
  (type) => `[auth] Sign-in failed type=${type}`,
);
/** A signed-in member's browser, whose session ends in this many days. */
async function memberFor(days: number) {
  await signIn(MEMBER);
  await request(capturedLink());
  for (const session of fixture.sessions.values())
    session["expires"] = new Date(Date.now() + days * DAY);
  logs.length = 0;
}
/** That browser's account check. */
async function accountCheck(days: number) {
  await memberFor(days);
  fixture.headers.set(
    "cookie",
    [...fixture.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
  );
  vi.doMock("../../src/access/evaluate", () => ({
    evaluateContentAccessForUser: async () => ({ granted: true }),
    normalizeRequestCountry: () => null,
  }));
  const { GET } = await import("../../src/app/api/nav-account/route");
  return async () => {
    const response = await GET();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // Neither the answer nor the page around it may touch the member's cookies.
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(fixture.responseHeaders.getSetCookie()).toEqual([]);
    return { status: response.status, body: await response.text() };
  };
}
const MEMBER_ANSWER = {
  status: 200,
  body: expect.stringMatching(
    /^\{"displayName":"Synthetic","hasProSubscription":true,"accountKey":"[0-9a-f]{16}"\}$/,
  ),
};
const NOBODY_ANSWER = {
  status: 200,
  body: '{"displayName":null,"hasProSubscription":false,"accountKey":null}',
};
const UNREAD_ANSWER = { status: 503, body: "" };
/** A session with its member, by the cookie. A new session's read-back has no member in it. */
const readsSession = (sql: string) =>
  sql.startsWith("select `egghead_Session`") && sql.includes("`egghead_User`");

/** What can fail, for a session with this many days left, and the lines it leaves. */
const FAULTS: [string, number, (sql: string) => boolean, ...string[]][] = [
  ["reading it fails", 29.5, readsSession, `${UNREAD}database`],
  [
    "the erasure check fails",
    29.5,
    (sql) => sql.includes("from `egghead_ErasureSuppression`"),
    `${UNREAD}database`,
  ],
  ["extending it fails", 10, (sql) => sql.startsWith("update `egghead_Session`"), ...AUTH_JS_SAYS],
  [
    "ending an old one fails",
    -1,
    (sql) => sql.startsWith("delete from `egghead_Session`"),
    ...AUTH_JS_SAYS,
  ],
];

describe("the account check when a session can't be read", () => {
  it.each(FAULTS)("%s: a 503 without a cookie, and then the same as before", async (...given) => {
    const [, days, failOn, ...said] = given;
    const check = await accountCheck(days);
    fixture.failOn = failOn;
    expect(await check()).toEqual(UNREAD_ANSWER);
    expect(logs).toEqual(said.map((entry) => [entry]));
    assertPrivateLogs();
    expect(fixture.sessions.size).toBe(1);
    fixture.failOn = () => false;
    expect(await check()).toEqual(days > 0 ? MEMBER_ANSWER : NOBODY_ANSWER);
    expect(logs).toHaveLength(said.length);
  });

  it("a session that was read but not extended is still the member's", async () => {
    const check = await accountCheck(10);
    let reads = 0;
    // Auth.js reads it; the storage reads it again before it extends it.
    fixture.failOn = (sql) => readsSession(sql) && ++reads > 1;
    expect(await check()).toEqual(MEMBER_ANSWER);
    expect(logs).toEqual([[`${UNREAD}database`]]);
  });

  it("Auth.js giving up altogether is a failure too", async () => {
    const check = await accountCheck(29.5);
    vi.stubEnv("AUTH_URL", "not an address");
    expect(await check()).toEqual(UNREAD_ANSWER);
    vi.stubEnv("AUTH_URL", BASE);
    expect(await check()).toEqual(MEMBER_ANSWER);
    expect(logs).toEqual([[`${UNREAD}other`]]);
  });

  it("Next stopping a page it only tries out leaves no line", async () => {
    const { DynamicServerError } = await import("next/dist/client/components/hooks-server-context");
    const { getCurrentUser } = await import("../../src/coursebuilder/current-user");
    fixture.headersError = new DynamicServerError("headers");
    expect(await getCurrentUser()).toBeNull();
    expect(logs).toEqual([]);
    fixture.headersError = new Error(MEMBER);
    expect(await getCurrentUser()).toBeNull();
    expect(logs).toEqual([[`${UNREAD}other`]]);
  });

  it("a missing setting is a failure, not a visitor", async () => {
    const check = await accountCheck(29.5);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    expect(await check()).toEqual(UNREAD_ANSWER);
    expect(logs.flat().filter((entry) => String(entry).startsWith(UNREAD))).toEqual([
      `${UNREAD}key`,
    ]);
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ["no cookie", () => fixture.headers.delete("cookie")],
    ["a session that isn't there", () => fixture.sessions.clear()],
    ["an erased member", async () => fixture.suppressed.add(await suppressionHmac(MEMBER, KEY))],
  ])("%s is nobody: a 200 without a line", async (_who, arrange) => {
    const check = await accountCheck(29.5);
    expect(await check()).toEqual(MEMBER_ANSWER);
    await arrange();
    expect(await check()).toEqual(NOBODY_ANSWER);
    expect(logs).toEqual([]);
  });

  it("only the check whose read failed says so, also beside a good one", async () => {
    const check = await accountCheck(29.5);
    let reads = 0;
    fixture.failOn = (sql) => readsSession(sql) && ++reads === 1;
    fixture.dbDelayMs = 5;
    const answers = await Promise.all([check(), check()]);
    expect(answers.toSorted((a, b) => a.status - b.status)).toEqual([MEMBER_ANSWER, UNREAD_ANSWER]);
  });

  it("every page still reads nobody, and a sign-in link opened with that cookie works", async () => {
    await accountCheck(29.5);
    const { getCurrentUser } = await import("../../src/coursebuilder/current-user");
    fixture.failOn = readsSession;
    expect(await getCurrentUser()).toBeNull();
    await signIn(MEMBER);
    const [before] = fixture.sessions.keys();
    const opened = await request(capturedLink());
    expect(opened.headers.get("location")).toBe(`${BASE}/profile`);
    // Auth.js takes the unread session for somebody else's, and puts a new one in its place.
    expect(fixture.sessions.size).toBe(1);
    expect([...fixture.sessions.keys()]).not.toContain(before);
    fixture.failOn = () => false;
    fixture.headers.set(
      "cookie",
      [...fixture.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    );
    expect((await getCurrentUser())?.id).toBe("existing");
  });
});

describe("the page behind a sign-in link, for a browser that's signed in", () => {
  /** What the server sends. */
  async function linkPage() {
    const [{ createElement }, { renderToReadableStream }, { default: SignInLinkPage }] =
      await Promise.all([
        import("react"),
        import("react-dom/server"),
        import("../../src/app/signin/link/page"),
      ]);
    const searchParams = Promise.resolve({ t: LINK_SECRET, next: RESUME });
    const stream = await renderToReadableStream(createElement(SignInLinkPage, { searchParams }));
    await stream.allReady;
    return new Response(stream).text();
  }
  /** That browser's cookies, as the page gets them. */
  const arrive = () =>
    fixture.headers.set(
      "cookie",
      [...fixture.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    );

  it("says who is signed in, and uses nothing up", async () => {
    await memberFor(29.5);
    arrive();
    const link = await seedSignInLink();
    const before = fixture.sql.length;
    const page = await linkPage();
    expect(page).toContain(MEMBER);
    expect(page).toContain("Continue");
    // It only reads, and never the link.
    const asked = fixture.sql.slice(before).map(({ sql }) => sql);
    expect(asked.length).toBeGreaterThan(0);
    expect(
      asked.filter((sql) => !sql.startsWith("select ") || sql.includes("VerificationToken")),
    ).toEqual([]);
    expect(fixture.tokens.has(link)).toBe(true);
    assertPrivateLogs();
  });

  it("reads nothing without a session cookie", async () => {
    await memberFor(29.5);
    fixture.cookies.clear();
    arrive();
    const before = fixture.sql.length;
    expect(await linkPage()).toContain("One more step");
    expect(fixture.sql.length).toBe(before);
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ["a session that was ended", () => fixture.sessions.clear()],
    [
      "a session that is over",
      () => {
        for (const session of fixture.sessions.values()) session["expires"] = new Date(0);
      },
    ],
    ["a blocked address", async () => fixture.suppressed.add(await suppressionHmac(MEMBER, KEY))],
    [
      "a session that can't be read",
      () => {
        fixture.failOn = readsSession;
      },
    ],
  ])("%s gets the page of a visitor", async (_what, arrange) => {
    const visitor = await linkPage();
    await memberFor(29.5);
    arrive();
    expect(await linkPage()).toContain(MEMBER);
    await arrange();
    expect(await linkPage()).toBe(visitor);
    expect(visitor).not.toContain(MEMBER);
  });

  it("the button switches to the link's account, and a used link leaves the browser as it is", async () => {
    await memberFor(29.5);
    const user = fixture.users.get("existing");
    fixture.users.set("buyer", { ...user, id: "buyer", email: "buyer-canary@example.test" });
    await seedSignInLink({ userId: "buyer" });
    const who = async () => (await request("session")).json();
    expect(await who()).toMatchObject({ user: { id: "existing", email: MEMBER } });
    expect((await clickSignInLink()).headers.get("location")).toBe(`${BASE}${RESUME}`);
    const buyer = { user: { id: "buyer", email: "buyer-canary@example.test" } };
    expect(await who()).toMatchObject(buyer);
    expect((await clickSignInLink()).headers.get("location")).toBe(
      `${BASE}/login?error=Verification`,
    );
    expect(await who()).toMatchObject(buyer);
    assertPrivateLogs();
  });
});

/** What `/api/auth/session` answers, and what it does to the member's cookie. */
async function sessionAnswer(options: Parameters<typeof request>[1] = {}) {
  const response = await request("session", options);
  const cookies = response.headers
    .getSetCookie()
    .filter((cookie) => cookie.includes("session-token"));
  return { status: response.status, body: await response.text(), cookies };
}
const CLEARED = [
  "__Secure-authjs.session-token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
];
const UNAVAILABLE = { status: 503, body: '{"error":"Session unavailable"}', cookies: [] };

describe("/api/auth/session when the session can't be read", () => {
  it.each(FAULTS)("%s: a 503 that keeps the cookie, then as before", async (...given) => {
    const [, days, failOn, ...said] = given;
    await memberFor(days);
    const kept = new Map(fixture.cookies);
    fixture.failOn = failOn;
    expect(await sessionAnswer()).toEqual(UNAVAILABLE);
    expect(fixture.cookies).toEqual(kept);
    expect(logs).toEqual(said.map((entry) => [entry]));
    assertPrivateLogs();
    fixture.failOn = () => false;
    const next = await sessionAnswer();
    // The same cookie still works. Only a session that had ended is cleared, as before.
    if (days > 0) expect(JSON.parse(next.body)).toMatchObject({ user: { email: MEMBER } });
    else expect(next).toEqual({ status: 200, body: "null", cookies: CLEARED });
  });

  it.each<[string, () => Promise<unknown> | void]>([
    ["a session nobody has", () => fixture.sessions.clear()],
    ["an erased person's", async () => fixture.suppressed.add(await suppressionHmac(MEMBER, KEY))],
    [
      "an old one",
      () => {
        for (const session of fixture.sessions.values()) session["expires"] = new Date(0);
      },
    ],
  ])("%s is still cleared", async (_whose, arrange) => {
    await memberFor(29.5);
    await arrange();
    expect(await sessionAnswer()).toEqual({ status: 200, body: "null", cookies: CLEARED });
    expect(logs).toEqual([]);
  });

  it("without a cookie there's nothing to read, also during a fault", async () => {
    await memberFor(29.5);
    fixture.cookies.clear();
    fixture.failSql = true;
    expect(await sessionAnswer()).toEqual({ status: 200, body: "null", cookies: [] });
  });

  it("a member whose session was read but not extended gets their own answer", async () => {
    await memberFor(10);
    let reads = 0;
    fixture.failOn = (sql) => readsSession(sql) && ++reads > 1;
    const [token] = fixture.sessions.keys();
    const answer = await sessionAnswer();
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ user: { email: MEMBER } });
    // Its cookie is renewed, as with every good answer.
    expect(answer.cookies).toEqual([
      expect.stringMatching(`^__Secure-authjs\\.session-token=${token};.* Expires=`),
    ]);
    expect(logs).toEqual([[`${UNREAD}database`]]);
  });

  it("the same for a POST, whose refusal without the form's token stays", async () => {
    await memberFor(29.5);
    const csrf: unknown = await (await request("csrf")).json();
    const post = (data: string) =>
      sessionAnswer({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(data));
            stream.close();
          },
        }),
      });
    fixture.failOn = readsSession;
    expect(await post(JSON.stringify(csrf))).toEqual(UNAVAILABLE);
    expect(await post("{}")).toEqual({ status: 400, body: "null", cookies: [] });
  });
});

/** Every character as `%xx`, the letters too. */
const percentEncode = (value: string) =>
  [...Buffer.from(value)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");

it.each([
  ["as mailed", (link: URL) => link],
  ["with a slash at the end", (link: URL) => new URL(`${link.pathname}/${link.search}`, link)],
  [
    "with double slashes",
    (link: URL) => new URL(`/api/auth//callback//postmark${link.search}`, link),
  ],
  [
    "with every character of the query encoded",
    (link: URL) => {
      const query = [...link.searchParams].map(
        ([name, value]) => `${name}=${percentEncode(value)}`,
      );
      return new URL(`${link.pathname}?${query.join("&")}`, link);
    },
  ],
  [
    "with small letters in its encoded characters",
    (link: URL) =>
      new URL(
        link.pathname + link.search.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()),
        link,
      ),
  ],
  [
    "with capital letters in its encoded characters",
    (link: URL) =>
      new URL(
        link.pathname + link.search.replace(/%[0-9a-f]{2}/g, (code) => code.toUpperCase()),
        link,
      ),
  ],
])("an emailed link signs the member in %s", async (_spelling, spell) => {
  await signIn(MEMBER);
  const link = new URL(capturedLink());
  expect(link.origin + link.pathname).toBe(`${BASE}/api/auth/callback/postmark`);
  const callback = await request(spell(link).href);
  expect(callback.headers.get("location")).toBe(`${BASE}/profile`);
  expect(await (await request("session")).json()).toMatchObject({ user: { email: MEMBER } });
});

it("an emailed link with its address in capitals still gets the answer of a wrong link", async () => {
  await signIn(MEMBER);
  const link = new URL(capturedLink());
  link.searchParams.set("email", MEMBER.toUpperCase());
  const callback = await request(link.href);
  expect(callback.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
});

it("actual callback signs in the unchanged existing member once and reads the session", async () => {
  await signIn(MEMBER);
  expect(sent).toHaveLength(1);
  expect(fixture.tokens.size).toBe(2);
  const link = capturedLink();
  const callback = await request(link);
  expect(callback.headers.get("location")).toBe(`${BASE}/profile`);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
  expect(fixture.tokens.size).toBe(0);
  expect(fixture.users.size).toBe(1);
  expect(fixture.sessions.size).toBe(1);
  fixture.cookies.clear();
  await request(link);
  expect(fixture.sessions.size).toBe(1);
  expect(fixture.sql.filter((q) => q.reader).every((q) => /^select /i.test(q.sql))).toBe(true);
  assertPrivateLogs();
});
it.each(["member", "unknown", "suppressed", "erased"])(
  "%s: incomplete email callbacks match invalid-token verification responses",
  async (identity) => {
    if (identity === "erased") fixture.users.clear();
    if (identity === "suppressed" || identity === "erased")
      fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    const email = encodeURIComponent(identity === "unknown" ? UNKNOWN : MEMBER);
    const invalid = await request(`callback/postmark?email=${email}&token=invalid`);
    expect(invalid.status).toBe(302);
    expect(invalid.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
    const sqlBeforeMalformed = fixture.sql.length;
    await [
      `callback/postmark?email=${email}`,
      `callback/postmark?email=${email}&token=`,
      "callback/postmark?token=invalid",
      "callback/postmark?email=&token=invalid",
      "callback/postmark",
    ].reduce(async (previous, path) => {
      await previous;
      const response = await request(path);
      expect(response.status).toBe(invalid.status);
      expect(response.headers.get("location")).toBe(invalid.headers.get("location"));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("pragma")).toBe("no-cache");
      expect(fixture.sql.length - sqlBeforeMalformed).toBe(0);
    }, Promise.resolve());
    expect(fixture.tokens.size).toBe(0);
    expect(fixture.sessions.size).toBe(0);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  },
);

it.each([undefined, "1"])(
  "incomplete callback uses the configured Auth origin, not the internal host (canary=%s)",
  async (canary) => {
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", canary);
    const response = await request(
      "https://internal.example.test/api/auth/callback/postmark?token=",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
    expect(fixture.sql).toHaveLength(0);
    expect(fixture.tokens.size).toBe(0);
    expect(fixture.sessions.size).toBe(0);
    assertPrivateLogs();
  },
);

it.each([
  {
    name: "AUTH_URL overrides both the internal URL and forwarded headers",
    authUrl: "https://configured.example.test",
    legacyUrl: undefined,
    forwarded: true,
    origin: "https://configured.example.test",
  },
  {
    name: "unset AUTH_URL with a forwarded public host keeps Auth.js request origin",
    authUrl: undefined,
    legacyUrl: undefined,
    forwarded: true,
    origin: "https://internal.example.test",
  },
  {
    name: "unset AUTH_URL selects NEXTAUTH_URL before the request origin",
    authUrl: undefined,
    legacyUrl: "https://legacy.example.test",
    forwarded: true,
    origin: "https://legacy.example.test",
  },
  {
    name: "no configured origin or forwarded headers uses the request URL",
    authUrl: undefined,
    legacyUrl: undefined,
    forwarded: false,
    origin: "https://internal.example.test",
  },
  {
    name: "configured URL origin drops userinfo like Auth.js",
    authUrl: "https://ignored@configured.example.test",
    legacyUrl: undefined,
    forwarded: true,
    origin: "https://configured.example.test",
  },
  {
    name: "empty AUTH_URL does not fall through to NEXTAUTH_URL",
    authUrl: "",
    legacyUrl: "https://legacy.example.test",
    forwarded: true,
    origin: "https://internal.example.test",
  },
])("malformed callback matches real invalid-token Location: $name", async (config) => {
  vi.stubEnv("AUTH_URL", config.authUrl);
  vi.stubEnv("NEXTAUTH_URL", config.legacyUrl);
  const headers = config.forwarded
    ? { "x-forwarded-host": "public.example.test", "x-forwarded-proto": "http" }
    : {};
  const callback = "https://internal.example.test/api/auth/callback/postmark";
  const email = encodeURIComponent(MEMBER);
  const invalid = await request(`${callback}?email=${email}&token=invalid`, { headers });
  expect(invalid.status).toBe(302);
  expect(invalid.headers.get("location")).toBe(`${config.origin}/login?error=Verification`);
  const sqlBeforeMalformed = fixture.sql.length;
  await [`?email=${email}`, `?email=${email}&token=`, "?token=invalid", ""].reduce(
    async (previous, query) => {
      await previous;
      const response = await request(`${callback}${query}`, { headers });
      expect(response.status).toBe(invalid.status);
      expect(response.headers.get("location")).toBe(invalid.headers.get("location"));
      expect(fixture.sql.length - sqlBeforeMalformed).toBe(0);
    },
    Promise.resolve(),
  );
  expect(fixture.tokens.size).toBe(0);
  expect(fixture.sessions.size).toBe(0);
  expect(sent).toHaveLength(0);
  assertPrivateLogs();
});

it.each(["token", "email"])(
  "callback follows core's last repeated %s value without losing a valid link",
  async (parameter) => {
    await signIn(MEMBER);
    const complete = new URL(capturedLink());
    const value = complete.searchParams.get(parameter);
    if (!value) throw new Error("Expected complete synthetic callback");
    const invalid = await request(
      `callback/postmark?email=${encodeURIComponent(MEMBER)}&token=invalid`,
    );
    const emptyLast = new URL(complete);
    emptyLast.searchParams.append(parameter, "");
    const sqlBeforeMalformed = fixture.sql.length;
    const refused = await request(emptyLast.toString());
    expect(refused.status).toBe(invalid.status);
    expect(refused.headers.get("location")).toBe(invalid.headers.get("location"));
    expect(fixture.sql.length - sqlBeforeMalformed).toBe(0);
    expect(fixture.sessions.size).toBe(0);
    expect(fixture.tokens.size).toBe(2);

    const emptyFirst = new URL(complete);
    emptyFirst.searchParams.delete(parameter);
    emptyFirst.searchParams.append(parameter, "");
    emptyFirst.searchParams.append(parameter, value);
    await request(emptyFirst.toString());
    expect(fixture.sessions.size).toBe(1);
    expect(fixture.tokens.size).toBe(0);
    assertPrivateLogs();
  },
);

it.each(["", "1"])(
  "GET malformed callback matches core redirect JSON when the return-redirect header is %j",
  async (value) => {
    const headers = { "X-Auth-Return-Redirect": value };
    const invalid = await request(
      `callback/postmark?email=${encodeURIComponent(MEMBER)}&token=invalid`,
      { headers },
    );
    const body = await invalid.text();
    expect(invalid.status).toBe(200);
    expect(invalid.headers.get("location")).toBeNull();
    expect(body).toBe(JSON.stringify({ url: `${BASE}/login?error=Verification` }));
    const sqlBeforeMalformed = fixture.sql.length;
    await [
      `callback/postmark?email=${encodeURIComponent(MEMBER)}`,
      `callback/postmark?email=${encodeURIComponent(MEMBER)}&token=`,
      "callback/postmark?token=invalid",
      "callback/postmark?token=invalid&token=",
    ].reduce(async (previous, path) => {
      await previous;
      const response = await request(path, { headers });
      expect(response.status).toBe(invalid.status);
      expect(response.headers.get("location")).toBe(invalid.headers.get("location"));
      expect(response.headers.get("content-type")).toBe(invalid.headers.get("content-type"));
      expect(await response.text()).toBe(body);
      expect(fixture.sql.length - sqlBeforeMalformed).toBe(0);
    }, Promise.resolve());
    expect(fixture.tokens.size).toBe(0);
    expect(fixture.sessions.size).toBe(0);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  },
);

it("an incomplete callback does not consume the complete valid link", async () => {
  await signIn(MEMBER);
  const complete = capturedLink();
  const incomplete = new URL(complete);
  incomplete.searchParams.delete("email");
  const response = await request(incomplete.toString());
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(fixture.sessions.size).toBe(0);
  expect(fixture.tokens.size).toBe(2);
  await request(complete);
  expect(fixture.sessions.size).toBe(1);
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});

it.each([-5000, 5000])(
  "an unused link refuses a replacement with %sms app-clock skew and burns its token",
  async (skew) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + skew);
    await signIn(MEMBER);
    clock.mockRestore();
    const link = capturedLink();
    fixture.users.clear();
    fixture.users.set("replacement", {
      id: "replacement",
      email: MEMBER,
      role: "user",
      fields: "{}",
      emailVerified: null,
      createdAt: new Date(now + 100),
    });
    const response = await request(link);
    expect(response.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
    await noSession();
    expect(fixture.tokens.size).toBe(0);
    await request(link);
    await noSession();
    assertPrivateLogs();
  },
);
const wentAfterLift = (waited: number) =>
  `[email] A requested email went after Postmark lifted its hold cause=held-lifted waited=${waited}`;
const HELD_LINE = [
  "[auth] Login-only email delivery failed cause=held alert=signin-email-not-sent",
];
for (const entry of ["public", "own form"] as const) {
  const ask = async (email = MEMBER) => {
    const answer =
      entry === "public"
        ? (await signIn(email, false)).headers.get("location")
        : await ownForm(email, false);
    expect(logs).toEqual([]);
    await flushAfterLift();
    return answer;
  };

  const liftMark = () => {
    const mark = [...fixture.marks.values()].find(({ identifier }) =>
      identifier.startsWith("hold-lift-send:"),
    );
    if (!mark) throw new Error("No mark");
    return mark;
  };
  const minutesPass = (minutes: number) => {
    const mark = liftMark();
    mark.expires = new Date(mark.expires.getTime() - minutes * 60_000);
  };

  /** The day's lift is taken, and how many of the few links. */
  const marks = () => {
    const kinds = [...fixture.marks.values()].map(({ identifier }) => identifier.split(":")[0]);
    return {
      lift: kinds.includes("hold-lift-send"),
      links: kinds.filter((kind) => kind === "signin-link-send").length,
    };
  };

  it(`${entry}: a member whose address Postmark holds gets a link that works, and it counts once`, async () => {
    const usual = await ask(UNKNOWN);
    logs.length = 0;
    hold = { asked: [], held: true, lift: "Deleted", more: 2 };
    expect(await ask()).toEqual(usual);
    expect(hold.asked).toEqual(["send", "lift", "send", "send", "send"]);
    expect(sent).toHaveLength(1);
    expect(marks()).toEqual({ lift: true, links: 1 });
    expect(logs).toEqual([[wentAfterLift(3)]]);
    assertPrivateLogs();
    await request(capturedLink());
    expect(await (await request("session")).json()).toMatchObject({ user: { id: "existing" } });
  });

  it(`${entry}: a second press while the first one waits for Postmark gets a link that works too`, async () => {
    hold = { asked: [], held: true, lift: "Deleted", more: 100 };
    await ask();
    expect(sent).toHaveLength(0);
    expect(logs).toEqual([
      ["[auth] Login-only email delivery failed cause=held-lifted alert=signin-email-not-sent"],
    ]);
    logs.length = 0;
    minutesPass(1);
    hold = { asked: [], held: false, lift: "Deleted", more: 3 };
    await ask();
    expect(hold.asked).toEqual(["send", "send", "send", "send"]);
    expect(sent).toHaveLength(1);
    expect(marks()).toEqual({ lift: true, links: 1 });
    expect(logs).toEqual([[wentAfterLift(7)]]);
    assertPrivateLogs();
    await request(capturedLink());
    expect(await (await request("session")).json()).toMatchObject({ user: { id: "existing" } });
  });

  it(`${entry}: an address that is really gone gets one lift a day, however often somebody asks`, async () => {
    const usual = await ask(UNKNOWN);
    const again = async () => {
      logs.length = 0;
      // The last email bounced.
      hold = { asked: [], held: true, lift: "Deleted" };
      expect(await ask()).toEqual(usual);
      return hold.asked;
    };
    expect(await again()).toEqual(["send", "lift", "send"]);
    minutesPass(3);
    await mapInOrder(["second", "third", "fourth"], async () => {
      expect(await again()).toEqual(["send"]);
      expect(logs).toEqual([HELD_LINE]);
      // Only the one that went counts.
      expect(marks()).toEqual({ lift: true, links: 1 });
    });
    expect(sent).toHaveLength(1);
    const lift = liftMark();
    const hours = (lift.expires.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
    lift.expires = new Date(0);
    expect(await again()).toEqual(["send", "lift", "send"]);
    assertPrivateLogs();
  });

  it(`${entry}: a hold that stays looks the same on the page, says why in the log and uses up no link`, async () => {
    const usual = await ask(UNKNOWN);
    logs.length = 0;
    // Postmark never answers the lift: another press may try again.
    hold = { asked: [], held: true, lift: "none" };
    expect(await ask()).toEqual(usual);
    expect(logs).toEqual([HELD_LINE]);
    expect(marks()).toEqual({ lift: false, links: 0 });
    assertPrivateLogs();
    logs.length = 0;
    // It says no, as after a complaint: nobody asks again today.
    hold.lift = "Failed";
    expect(await ask()).toEqual(usual);
    expect(logs).toEqual([HELD_LINE]);
    minutesPass(3);
    logs.length = 0;
    expect(await ask()).toEqual(usual);
    expect(logs).toEqual([HELD_LINE]);
    expect(hold.asked).toEqual(["send", "lift", "send", "lift", "send"]);
    expect(sent).toHaveLength(0);
    expect(marks()).toEqual({ lift: true, links: 0 });
    assertPrivateLogs();
  });

  it(`${entry}: somebody blocked here while Postmark was asked keeps the hold`, async () => {
    hold = { asked: [], held: true, lift: "Deleted" };
    const { asked } = hold;
    const digest = await suppressionHmac(MEMBER, KEY);
    vi.spyOn(asked, "push").mockImplementation((what) => {
      fixture.suppressed.add(digest);
      return Reflect.set(asked, asked.length, what) ? asked.length : 0;
    });
    await ask();
    expect(asked).toEqual(["send"]);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  });
}
it("mail failure after the response keeps the fixed redacted operational signal", async () => {
  providerFails = true;
  const response = await signIn(MEMBER, false);
  expect(response.headers.get("location")).toBe(
    `${BASE}/api/auth/verify-request?provider=postmark&type=email`,
  );
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
  expect(logs).toEqual([]);
  await flushAfter();
  expect(logs).toEqual([
    ["[auth] Login-only email delivery failed cause=unanswered alert=signin-email-not-sent"],
  ]);
  // The mail service was asked and gave no answer: the email may have gone, so it counts.
  expect(fixture.marks.size).toBe(1);
  assertPrivateLogs();
});
it("the assembled synthetic preview failure logs only after the acknowledgment", async () => {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_FORCE_SYNTHETIC_SEND_FAILURE", "1");
  const email = "sec-test+eh-after@qa.ratking.sh";
  const user = fixture.users.get("existing");
  if (!user) throw new Error("Missing synthetic member");
  fixture.users.set("existing", { ...user, email });
  await signIn(email, false);
  expect(fixture.tokens.size).toBe(0);
  expect(logs).toEqual([]);
  expect(sent).toHaveLength(0);
  await flushAfter();
  expect(logs).toEqual([
    ["[auth] Login-only email delivery failed cause=other alert=signin-email-not-sent"],
  ]);
  expect(sent).toHaveLength(0);
  expect(JSON.stringify(logs)).not.toContain(email);
  // The mail service was never asked, so none of the three emails is used up.
  expect(fixture.marks.size).toBe(0);
  assertPrivateLogs();
});
it("suppression is rechecked after the response before any mail is sent", async () => {
  await signIn(MEMBER, false);
  expect(fixture.tokens.size).toBe(0);
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  await flushAfter();
  expect(sent).toHaveLength(0);
  expect(fixture.sessions.size).toBe(0);
  assertPrivateLogs();
});
it("failed after scheduling stays generic and emits the same fixed signal", async () => {
  fixture.failAfterSchedule = true;
  await signIn(MEMBER);
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
  expect(logs).toEqual([
    ["[auth] Login-only email delivery failed cause=other alert=signin-email-not-sent"],
  ]);
  assertPrivateLogs();
});
it.each(["member", "unknown", "suppressed", "erased", "failed-read"])(
  "%s always performs suppression, exact user lookup, suppression on the auth pool",
  async (identity) => {
    if (identity === "suppressed" || identity === "erased")
      fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    if (identity === "erased") fixture.users.clear();
    fixture.failSql = identity === "failed-read";
    const { getLoginOnlyAuthStorage } = await import("../../src/server/beta-auth-storage");
    fixture.sql.length = 0;
    const { withLoginOnlyRequestPhase } =
      await import("../../src/coursebuilder/login-only-deferred-work");
    const user = await withLoginOnlyRequestPhase(() =>
      getLoginOnlyAuthStorage().getUserByEmail(identity === "unknown" ? UNKNOWN : MEMBER),
    );
    expect(Boolean(user)).toBe(identity === "member");
    expect(
      fixture.sql.map(({ sql, reader }) => ({
        table: sql.includes("from `egghead_ErasureSuppression`")
          ? "suppression"
          : sql.includes("from `egghead_User`")
            ? "user"
            : "unexpected",
        reader,
      })),
    ).toEqual([
      { table: "suppression", reader: false },
      { table: "user", reader: false },
      { table: "suppression", reader: false },
    ]);
    assertPrivateLogs();
  },
);
const OLD = "old-free-account@example.test";
/** Old free accounts are brought back, and OLD had one. Who is at an address is decided by
 * the routing's own suites; here it's what `route` says. `reads` has each address asked for,
 * and each look for a payment that is still being finished. */
function oldAccounts() {
  const state = {
    route: async (email: string): Promise<SignupRoute> =>
      email === OLD ? { kind: "cb_link", railsUserId: parseRailsUserId(4242) } : { kind: "cb_new" },
    payment: async (): Promise<{ state: string; sessionId: string | null }[]> => [],
    /** What the transaction answers at the button. */
    account: async (newUserId: () => string): Promise<string | null> => {
      const user = fixture.users.get("existing");
      const id = newUserId();
      fixture.users.set(id, { ...user, id, email: OLD });
      return id;
    },
    newUserId: () => "came-back",
    reads: new Array<string>(),
  };
  vi.stubEnv("EGGHEAD_OLD_ACCOUNTS_BACK", "1");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  vi.doMock("../../src/signup/signup-route", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    resolveMembershipIdentity: (input: { emailNormalized: string }) => {
      state.reads.push(input.emailNormalized);
      return state.route(input.emailNormalized);
    },
  }));
  vi.doMock("../../src/subscriptions/database", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getMembershipSqlClient: () => ({
      query: async () => {
        state.reads.push("payment");
        return [await state.payment(), []];
      },
    }),
    getMembershipDatabase: () => ({
      transaction: (work: (transaction: unknown) => unknown) => work({}),
    }),
  }));
  vi.doMock("../../src/subscriptions/account-at-address", () => ({
    accountAtAddress: (_: unknown, __: unknown, deps: { newUserId: () => string }) =>
      state.account(deps.newUserId),
    runtimeAccountDeps: { newUserId: () => state.newUserId() },
  }));
  onTestFinished(() => {
    vi.doUnmock("../../src/signup/signup-route");
    vi.doUnmock("../../src/subscriptions/database");
    vi.doUnmock("../../src/subscriptions/account-at-address");
  });
  return state;
}
it.each(["public", "own-form"])(
  "%s: 30 warm requests per identity share the first bucket and stay within 20ms at median/p90",
  async (surface) => {
    // Somebody with an old free account, while those are brought back.
    type Identity = "member" | "unknown" | "suppressed" | "erased" | "old account";
    const identities: Identity[] = ["member", "unknown", "suppressed", "erased", "old account"];
    const samples: Record<Identity, number[]> = {
      member: [],
      unknown: [],
      suppressed: [],
      erased: [],
      "old account": [],
    };
    const old = oldAccounts();
    const user = fixture.users.get("existing");
    if (!user) throw new Error("Missing synthetic member");
    const hash = await suppressionHmac(MEMBER, KEY);
    fixture.providerDelayMs = 250;
    fixture.dbDelayMs = 30;
    const pipelineTimes: number[] = [];
    const sample = async (index: number): Promise<void> => {
      if (index === 175) return;
      // Counterbalance both position and predecessor across five-request blocks.
      const order = [0, 1, 4, 2, 3];
      const offset = order[index % identities.length];
      if (offset === undefined) throw new Error("Missing timing order");
      const identity =
        identities[(offset + Math.floor(index / identities.length)) % identities.length];
      if (!identity) throw new Error("Missing timing identity");
      fixture.users.set("existing", user);
      fixture.tokens.clear();
      fixture.sql.length = 0;
      fixture.suppressed.clear();
      if (identity === "suppressed" || identity === "erased") fixture.suppressed.add(hash);
      if (identity === "erased") fixture.users.delete("existing");
      const email = identity === "old account" ? OLD : identity === "unknown" ? UNKNOWN : MEMBER;
      fixture.marks.clear();
      old.reads.length = 0;
      const start = performance.now();
      if (surface === "public") await signIn(email, false);
      else await ownForm(email, false);
      const elapsed = performance.now() - start;
      if (index >= 25) samples[identity].push(elapsed);
      expect(old.reads).toEqual([]);
      expect(fixture.tokens.size).toBe(0);
      expect(fixture.sql.some(({ sql }) => !sql.startsWith("select "))).toBe(false);
      expect(
        fixture.sql
          .filter(({ sql }) => sql.startsWith("select "))
          .map(({ sql }) => (sql.includes("from `egghead_User`") ? "user" : "suppression")),
      ).toEqual(["suppression", "user", "suppression", "suppression", "user", "suppression"]);
      const afterStart = performance.now();
      await flushAfter();
      if (identity === "member" && index >= 25) pipelineTimes.push(performance.now() - afterStart);
      // The public route never offers one.
      if (identity === "old account")
        expect(old.reads).toEqual(surface === "public" ? [] : [OLD, "payment"]);
      return sample(index + 1);
    };
    await sample(0);
    const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
    expect(pipelineTimes).toHaveLength(30);
    const pipelineP99Ms = percentile(pipelineTimes, 0.99);
    const waves =
      Math.ceil(queue.LOGIN_ONLY_DEFERRED_QUEUE_LIMIT / queue.LOGIN_ONLY_DEFERRED_CONCURRENCY) + 1;
    process.stdout.write(
      "CANARY_PIPELINE " +
        JSON.stringify({
          surface,
          samples: pipelineTimes.length,
          pipelineP99Ms,
          fullQueueWaves: waves,
          p99PlanningMs: waves * pipelineP99Ms,
          maxQueueWaitMs: queue.LOGIN_ONLY_DEFERRED_MAX_WAIT_MS,
          pipelineReserveMs: queue.LOGIN_ONLY_PIPELINE_RESERVE_MS,
          lifetimeMarginMs: queue.LOGIN_ONLY_LIFETIME_MARGIN_MS,
          maxDurationSeconds: queue.LOGIN_ONLY_MAX_DURATION_SECONDS,
          note: "synthetic full pipeline after response; includes dispatch, no queue backlog; p99 at n=30 is max, not a worst-case bound",
        }) +
        "\n",
    );
    expect(pipelineP99Ms).toBeLessThan(queue.LOGIN_ONLY_PIPELINE_RESERVE_MS);
    expect(
      queue.LOGIN_ONLY_DEFERRED_MAX_WAIT_MS +
        queue.LOGIN_ONLY_PIPELINE_RESERVE_MS +
        queue.LOGIN_ONLY_LIFETIME_MARGIN_MS,
    ).toBeLessThan(queue.LOGIN_ONLY_MAX_DURATION_SECONDS * 1000);
    const medians = identities.map((identity) => ({ identity, ms: median(samples[identity]) }));
    const p90 = identities.map((identity) => ({
      identity,
      ms: percentile(samples[identity], 0.9),
    }));
    const p99 = identities.map((identity) => ({
      identity,
      ms: percentile(samples[identity], 0.99),
    }));
    const gap =
      Math.max(...medians.map((result) => result.ms)) -
      Math.min(...medians.map((result) => result.ms));
    const p90Gap =
      Math.max(...p90.map((result) => result.ms)) - Math.min(...p90.map((result) => result.ms));
    process.stdout.write(
      `CANARY_TIMING ${JSON.stringify({ surface, mailDelayMs: 250, dbDelayMs: 30, samples: 30, medians, p90, p99, gapMs: gap, p90GapMs: p90Gap })}\n`,
    );
    expect(gap).toBeLessThan(20);
    expect(p90Gap).toBeLessThan(20);
    const p99Gap =
      Math.max(...p99.map((result) => result.ms)) - Math.min(...p99.map((result) => result.ms));
    const buckets = identities.map((identity) =>
      Array.from(
        new Set(samples[identity].map((ms) => Math.floor(ms / LOGIN_ONLY_RESPONSE_FLOOR_MS))),
      ),
    );
    expect(buckets).toEqual([[1], [1], [1], [1], [1]]);
    process.stdout.write(
      `CANARY_BUCKETS ${JSON.stringify({ surface, buckets, p99GapMs: p99Gap })}\n`,
    );
    const quantiles = [0, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 1];
    const table = identities.map((identity) => ({
      identity,
      n: samples[identity].length,
      // Residual within the first bucket, not a cropped/filtered sample set.
      residualMs: quantiles.map(
        (q) =>
          percentile(samples[identity], q || 1 / samples[identity].length) -
          LOGIN_ONLY_RESPONSE_FLOOR_MS,
      ),
    }));
    const pairs = identities.flatMap((left, index) =>
      identities.slice(index + 1).map((right) => {
        const a = samples[left];
        const b = samples[right];
        const points = new Set([...a, ...b]);
        const d = Math.max(
          ...Array.from(points, (point) =>
            Math.abs(
              a.filter((x) => x <= point).length / a.length -
                b.filter((x) => x <= point).length / b.length,
            ),
          ),
        );
        return { left, right, d };
      }),
    );
    const ksReference = Math.sqrt(-0.5 * Math.log(0.05 / (2 * pairs.length))) * Math.sqrt(2 / 30);
    process.stdout.write(
      `CANARY_IN_BUCKET ${JSON.stringify({ surface, quantiles, table, pairs, ksReference, note: "30/class; asymptotic Bonferroni 5% reference only, not proof of equal tails" })}\n`,
    );
    // Bulk quantiles share the already-declared 20 ms tolerance. Retain all
    // observations and report p95/p99/max, even when their gaps exceed it.
    for (const q of [0.25, 0.5, 0.75, 0.9]) {
      const values = identities.map((identity) => percentile(samples[identity], q));
      expect(Math.max(...values) - Math.min(...values)).toBeLessThan(20);
    }
    for (const values of Object.values(samples))
      expect(Math.min(...values)).toBeGreaterThanOrEqual(LOGIN_ONLY_RESPONSE_FLOOR_MS);
    assertPrivateLogs();
  },
  180_000,
);
it.each([
  { method: "GET", path: "signin/postmark" },
  { method: "POST", path: "signin/postmark" }, // absent CSRF
  { method: "GET", path: "callback/postmark?email=unknown%40example.test&token=invalid" },
  { method: "GET", path: "signin" },
  { method: "GET", path: "error" },
  { method: "GET", path: "signout" },
  { method: "GET", path: "session" },
  { method: "POST", path: "unknown-action" },
  { method: "PUT", path: "signin/postmark" },
  { method: "HEAD", path: "signin/postmark" },
  { method: "OPTIONS", path: "signin/postmark" },
  { method: "GET", path: "csrf" },
  { method: "GET", path: "providers" },
])("dispatch $method $path is bucketed or performs no identity work", async ({ method, path }) => {
  fixture.sql.length = 0;
  const start = performance.now();
  await request(path, { method });
  const elapsed = performance.now() - start;
  if (path === "csrf" || path === "providers") expect(fixture.sql).toEqual([]);
  else expect(elapsed).toBeGreaterThanOrEqual(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  assertPrivateLogs();
});
it.each(["not-an-email", MEMBER])(
  "own-form validation and odd callback are fenced: %s",
  async (email) => {
    fixture.sql.length = 0;
    const start = performance.now();
    const result = await ownForm(email, false, "//elsewhere.example.test/odd");
    expect(performance.now() - start).toBeGreaterThanOrEqual(LOGIN_ONLY_RESPONSE_FLOOR_MS);
    expect(JSON.stringify(result)).not.toContain("elsewhere.example.test");
    if (email !== MEMBER) expect(fixture.sql).toEqual([]);
    await flushAfter();
  },
);
it("public admission/timer precedes body parsing and email normalization", async () => {
  const csrf: unknown = await (await request("csrf")).json();
  const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof token !== "string") throw new Error("Missing CSRF");
  const floor = await import("../../src/coursebuilder/login-only-response-floor");
  const admit = vi.spyOn(floor, "admitLoginOnlyRequest");
  const body = vi.spyOn(Request.prototype, "text");
  const normalize = vi.spyOn(String.prototype, "normalize");
  await request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email: MEMBER, csrfToken: token }),
    flushAfter: false,
  });
  const timerOrder = admit.mock.invocationCallOrder[0];
  const bodyOrder = body.mock.invocationCallOrder[0];
  const index = normalize.mock.contexts.findIndex((context) => String(context) === MEMBER);
  const normalizeOrder = normalize.mock.invocationCallOrder[index];
  if (timerOrder === undefined || bodyOrder === undefined || normalizeOrder === undefined)
    throw new Error("Missing timer/body/normalization observation");
  expect(bodyOrder).toBeGreaterThan(timerOrder);
  expect(normalizeOrder).toBeGreaterThan(bodyOrder);
  await flushAfter();
});
it("own-form timer precedes FormData access and normalization", async () => {
  const floor = await import("../../src/coursebuilder/login-only-response-floor");
  const admit = vi.spyOn(floor, "admitLoginOnlyRequest");
  const form = new FormData();
  const body = vi.spyOn(form, "get");
  const trim = vi.spyOn(String.prototype, "trim");
  await ownForm(MEMBER, false, "/profile", form);
  const timerOrder = admit.mock.invocationCallOrder[0];
  const bodyOrder = body.mock.invocationCallOrder[0];
  const index = trim.mock.contexts.findIndex((context) => String(context) === MEMBER);
  const normalizeOrder = trim.mock.invocationCallOrder[index];
  if (timerOrder === undefined || bodyOrder === undefined || normalizeOrder === undefined)
    throw new Error("Missing timer/body/normalization observation");
  expect(bodyOrder).toBeGreaterThan(timerOrder);
  expect(normalizeOrder).toBeGreaterThan(bodyOrder);
  await flushAfter();
});
it("saturated public and own-form entries refuse before body or identity work", async () => {
  const { admitLoginOnlyRequest, LOGIN_ONLY_MAX_HELD_REQUESTS } =
    await import("../../src/coursebuilder/login-only-response-floor");
  const releases = Array.from({ length: LOGIN_ONLY_MAX_HELD_REQUESTS }, () =>
    admitLoginOnlyRequest(),
  );
  expect(releases.filter(Boolean)).toHaveLength(50);
  expect(admitLoginOnlyRequest()).toBeNull();
  try {
    const form = new FormData();
    const get = vi.spyOn(form, "get");
    const readBody = vi.spyOn(Request.prototype, "text");
    const started = performance.now();
    fixture.sql.length = 0;
    const responses = await Promise.all(
      [MEMBER, UNKNOWN].map((email) =>
        request("signin/postmark", {
          method: "POST",
          body: new URLSearchParams({ email }),
          flushAfter: false,
        }),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([429, 429]);
    expect(await responses[0]?.text()).toBe(await responses[1]?.text());
    const action = await ownForm(MEMBER, false, "/profile", form);
    expect(action).toEqual({ redirect: expect.stringContaining("/login?error=EmailSignin") });
    expect(get).not.toHaveBeenCalled();
    expect(readBody).not.toHaveBeenCalled();
    expect(performance.now() - started).toBeLessThan(LOGIN_ONLY_RESPONSE_FLOOR_MS);
    expect(fixture.sql).toEqual([]);
  } finally {
    await Promise.all(releases.map((release) => (release ? release() : Promise.resolve())));
  }
});
it("a slow tail returns at the exact next bucket and logs only in after", async () => {
  const { startLoginOnlyResponseFloor, LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED } =
    await import("../../src/coursebuilder/login-only-response-floor");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const finish = startLoginOnlyResponseFloor();
  await vi.advanceTimersByTimeAsync(LOGIN_ONLY_RESPONSE_FLOOR_MS + 100);
  let completedAt: number | undefined;
  const waiting = finish().then(() => {
    completedAt = performance.now();
    return completedAt;
  });
  expect(logs).toEqual([]);
  await vi.advanceTimersByTimeAsync(LOGIN_ONLY_RESPONSE_FLOOR_MS - 101);
  expect(completedAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await waiting;
  expect(completedAt).toBe(2 * LOGIN_ONLY_RESPONSE_FLOOR_MS);
  expect(logs).toEqual([]);
  await flushAfter();
  expect(logs).toEqual([[LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED]]);
});
it.each([
  ["public", "transaction"],
  ["own-form", "transaction"],
  ["public", "eligibility"],
  ["own-form", "eligibility"],
])(
  "%s: a non-member keeps its first bucket while the previous member %s is stalled",
  async (surface, stalled) => {
    fixture.dbDelayMs = 30;
    await (surface === "public" ? signIn(MEMBER, false) : ownForm(MEMBER, false));
    expect(fixture.tokens.size).toBe(0);
    let release = fixture.onTokenInsert;
    let reached = fixture.onTokenInsert;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (stalled === "eligibility") {
      fixture.stallDeferredUserRead = true;
      fixture.deferredReadGate = gate;
    } else fixture.tokenGate = gate;
    const started = new Promise<void>((resolve) => {
      reached = resolve;
    });
    if (stalled === "eligibility") fixture.onDeferredUserRead = reached;
    else fixture.onTokenInsert = reached;
    const background = flushAfter();
    try {
      await started;
      const deferredQueries = fixture.sql.slice(6);
      expect(deferredQueries.length).toBeGreaterThan(0);
      expect(deferredQueries.every(({ deferredPool }) => deferredPool)).toBe(true);
      const before = performance.now();
      await (surface === "public" ? signIn(UNKNOWN, false) : ownForm(UNKNOWN, false));
      const elapsed = performance.now() - before;
      expect(Math.floor(elapsed / LOGIN_ONLY_RESPONSE_FLOOR_MS)).toBe(1);
      expect(fixture.tokens.size).toBe(0);
      expect(sent).toHaveLength(0);
      const authPools = fixture.pools.filter((pool) => pool.user === "auth");
      expect(authPools.some((pool) => pool.connectionLimit === 2)).toBe(true);
      expect(authPools.some((pool) => pool.connectionLimit === undefined)).toBe(true);
      expect(authPools.every((pool) => pool.queueLimit === 50)).toBe(true);
    } finally {
      release();
      await background;
      await flushAfter();
    }
    expect(fixture.tokens.size).toBe(2);
    expect(sent).toHaveLength(1);
  },
);

it("explicit session-read and sign-out entries keep authenticated sessions working", async () => {
  await signIn(MEMBER);
  await request(capturedLink());
  fixture.headers.set(
    "cookie",
    [...fixture.cookies].map(([name, value]) => name + "=" + value).join("; "),
  );
  const { getCurrentUser } = await import("../../src/coursebuilder/current-user");
  expect((await getCurrentUser())?.id).toBe("existing");
  const { signOut } = await import("../../src/server/auth");
  await signOut({ redirect: false });
  expect(fixture.sessions.size).toBe(0);
  assertPrivateLogs();
});

it.each(["public", "own-form"])(
  "%s: missing deferred storage refuses before any identity SQL or mail",
  async (surface) => {
    const life = await import("../../src/coursebuilder/login-only-deferred-work");
    let invoke: (() => void | PromiseLike<void>) | undefined;
    vi.spyOn(life, "deferLoginOnlyDelivery").mockImplementation((deliver) => {
      // Deliberate malformed runtime injection, not a widened typed capability.
      invoke = () => Reflect.apply(deliver, undefined, [undefined]);
    });
    await (surface === "public" ? signIn(MEMBER, false) : ownForm(MEMBER, false));
    expect(fixture.sql).toHaveLength(6);
    if (!invoke) throw new Error("Missing captured deferred delivery");
    await expect(Promise.resolve().then(invoke)).rejects.toThrow(
      "Deferred login-only storage is required",
    );
    await flushAfter();
    expect(fixture.sql).toHaveLength(6);
    expect(fixture.tokens.size).toBe(0);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  },
);

it.each(["public", "own-form"])(
  "%s: forced foreground handle in deferred code is refused",
  async (surface) => {
    const db = await import("../../src/db/auth-database");
    const original = db.getAuthMysqlPool;
    let foreground: ReturnType<typeof original> | undefined;
    vi.spyOn(db, "getAuthMysqlPool").mockImplementation((purpose = "request") => {
      if (purpose === "deferred-token") {
        if (!foreground) throw new Error("No captured request handle");
        return foreground;
      }
      foreground = original(purpose);
      return foreground;
    });
    await (surface === "public" ? signIn(MEMBER, false) : ownForm(MEMBER, false));
    expect(fixture.sql).toHaveLength(6);
    await flushAfter();
    expect(fixture.sql).toHaveLength(6);
    expect(fixture.tokens.size).toBe(0);
    expect(sent).toHaveLength(0);
    expect(logs).toContainEqual(["[auth] Login-only identity lookup failed"]);
    assertPrivateLogs();
  },
);

it.each(
  ["public", "own-form"].flatMap((surface) =>
    ["lost context", "pre-ack promise", "in-flight query", "timer", "event emitter"].map(
      (mode) => ({
        surface,
        mode,
      }),
    ),
  ),
)("$surface: foreground guard refuses $mode after acknowledgment", async ({ surface, mode }) => {
  const db = await import("../../src/db/auth-database");
  const { AUTH_QUERY_FINGERPRINTS } = await import("../../src/db/auth-query-fingerprints");
  const { createDeferredLoginOnlyStorage } = await import("../../src/server/beta-auth-storage");
  const outside = new AsyncResource("login-only-lost-context");
  const original = db.getAuthMysqlPool;
  let probe: (() => Promise<void>) | undefined;
  vi.spyOn(db, "getAuthMysqlPool").mockImplementation((purpose = "request") => {
    const client = original(purpose);
    if (purpose !== "request" || probe) return client;
    const captured = client.pool;
    const attempt = () =>
      expect(() =>
        captured.query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["synthetic", 1]),
      ).toThrow("acknowledgment boundary");
    if (mode === "lost context") {
      probe = async () =>
        outside.runInAsyncScope(() => {
          attempt();
          expect(() => original("request")).toThrow("acknowledgment boundary");
          expect(createDeferredLoginOnlyStorage).toThrow("acknowledgment boundary");
        });
    } else if (mode === "in-flight query") {
      let release = fixture.onTokenInsert;
      fixture.foregroundReadGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = client
        .query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["delayed-phase-probe", 1])
        .then(
          () => {
            throw new Error("Late foreground rows escaped");
          },
          (error: unknown) => {
            expect(error).toBeInstanceOf(Error);
            expect(String(error)).toContain("acknowledgment boundary");
          },
        );
      probe = async () => {
        release();
        await pending;
      };
    } else if (mode === "event emitter") {
      const emitter = new EventEmitter();
      emitter.once("probe", attempt);
      probe = async () => {
        emitter.emit("probe");
      };
    } else {
      let resume = fixture.onTokenInsert;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const done =
        mode === "pre-ack promise"
          ? gate.then(attempt)
          : new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                void gate.then(attempt).then(resolve, reject);
              }, 0);
            });
      probe = async () => {
        resume();
        await done;
      };
    }
    return client;
  });
  try {
    await (surface === "public" ? signIn(MEMBER, false) : ownForm(MEMBER, false));
    if (!probe) throw new Error("Request handle was not captured");
    const before = fixture.sql.length;
    await probe();
    expect(fixture.sql).toHaveLength(before);
    await flushAfter();
    expect(fixture.sql.slice(before).every((row) => row.deferredPool)).toBe(true);
    expect(fixture.tokens.size).toBe(2);
    expect(sent).toHaveLength(1);
  } finally {
    outside.emitDestroy();
  }
});

it.each(["public", "own-form"])(
  "%s: bounded deferred queue waits FIFO, alarms overflow, never changes acknowledgment",
  async (surface) => {
    const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
    let release = fixture.onTokenInsert;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: number[] = [];
    const work = Array.from({ length: 52 }, (_, i) =>
      queue.runBoundedLoginOnlyDeferredWork(async () => {
        started.push(i);
        if (i < 2) await gate;
      }),
    );
    await Promise.resolve();
    expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 50, dropped: 0 });
    expect(started).toEqual([0, 1]);
    try {
      await [MEMBER, UNKNOWN].reduce(async (previous, email) => {
        await previous;
        const before = performance.now();
        if (surface === "public") {
          const csrf: unknown = await (await request("csrf", { flushAfter: false })).json();
          const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
          if (typeof token !== "string") throw new Error("Missing CSRF");
          await request("signin/postmark", {
            method: "POST",
            flushAfter: false,
            body: new URLSearchParams({ email, csrfToken: token, callbackUrl: BASE + "/profile" }),
          });
        } else await ownForm(email, false);
        expect(Math.floor((performance.now() - before) / LOGIN_ONLY_RESPONSE_FLOOR_MS)).toBe(1);
      }, Promise.resolve());
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 50, dropped: 0 });
      expect(fixture.tokens.size).toBe(0);
      // Overflow happens only when the member's after callback runs, not during
      // its admission/response. Its mail is lost, and is explicitly alarmed.
      await flushAfter();
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 50, dropped: 1 });
      // The other address has no account, so it never needs a place in the queue.
      expect(logs).toEqual([[queue.LOGIN_ONLY_DEFERRED_OVERFLOW], notSent("no_account")]);
      expect(sent).toHaveLength(0);
      expect(started).toEqual([0, 1]);
    } finally {
      release();
      await Promise.all(work);
    }
    expect(started).toEqual(Array.from({ length: 52 }, (_, i) => i));
    expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 1 });
    assertPrivateLogs();
  },
);

it("queued deadlines alarm and release waiters while both workers stay stalled", async () => {
  const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let release = fixture.onTokenInsert;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = Array.from({ length: 2 }, () => queue.runBoundedLoginOnlyDeferredWork(() => gate));
  const queuedRun = vi.fn(async () => {});
  const queued = queue.runBoundedLoginOnlyDeferredWork(queuedRun);
  await vi.advanceTimersByTimeAsync(queue.LOGIN_ONLY_DEFERRED_MAX_WAIT_MS - 1);
  expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 1, dropped: 0 });
  await vi.advanceTimersByTimeAsync(1);
  await queued;
  expect(queuedRun).not.toHaveBeenCalled();
  expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 0, dropped: 1 });
  expect(logs).toEqual([[queue.LOGIN_ONLY_DEFERRED_OVERFLOW]]);
  release();
  await Promise.all(active);
  expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 1 });
});

it.each(["public", "own-form"])(
  "%s: foreground time consumes the stored application-entry deadline, not a fresh enqueue budget",
  async (surface) => {
    const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
    const db = await import("../../src/db/auth-database");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    // Nonzero origin catches implementations that accidentally store zero.
    await vi.advanceTimersByTimeAsync(10_000);
    const enteredAt = performance.now();
    let release = fixture.onTokenInsert;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = Array.from({ length: 2 }, () =>
      queue.runBoundedLoginOnlyDeferredWork(() => held),
    );
    const original = db.getAuthMysqlPool;
    let reached = fixture.onTokenInsert;
    const reading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    vi.spyOn(db, "getAuthMysqlPool").mockImplementation((purpose = "request") => {
      const client = original(purpose);
      if (purpose === "request") reached();
      return client;
    });
    let releaseRead = fixture.onTokenInsert;
    fixture.requestReadGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const floor = await import("../../src/coursebuilder/login-only-response-floor");
    const admit = floor.admitLoginOnlyRequest;
    let foregroundDone = fixture.onTokenInsert;
    const foregroundComplete = new Promise<void>((resolve) => {
      foregroundDone = resolve;
    });
    vi.spyOn(floor, "admitLoginOnlyRequest").mockImplementation(() => {
      const complete = admit();
      return complete
        ? () => {
            foregroundDone();
            return complete();
          }
        : null;
    });
    let background: Promise<void> | undefined;
    try {
      // Real route/action entry and coordinator. Hold the first native-transport
      // read for 120 seconds; observe completion before advancing the bucket.
      // Barriers let real crypto settle without assuming timer/microtask order.
      const response = surface === "public" ? signIn(MEMBER, false) : ownForm(MEMBER, false);
      await reading;
      expect(performance.now()).toBe(enteredAt);
      const foregroundMs = 120_000;
      const bucketMs =
        Math.ceil(foregroundMs / LOGIN_ONLY_RESPONSE_FLOOR_MS) * LOGIN_ONLY_RESPONSE_FLOOR_MS;
      await vi.advanceTimersByTimeAsync(foregroundMs);
      releaseRead();
      await foregroundComplete;
      await vi.advanceTimersByTimeAsync(bucketMs - foregroundMs);
      await response;
      expect(performance.now()).toBe(enteredAt + bucketMs);
      expect(fixture.sql).toHaveLength(6);
      expect(
        fixture.sql.every(({ sql, deferredPool }) => sql.startsWith("select ") && !deferredPool),
      ).toBe(true);
      expect(fixture.tokens.size).toBe(0);
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 0, dropped: 0 });
      // Include a separate post-ack dispatch delay: entry, ack, and enqueue
      // are distinct clocks. Neither later timestamp may reset the budget.
      await vi.advanceTimersByTimeAsync(3_000);
      const enqueuedAt = performance.now();
      const entryDeadline =
        enteredAt +
        queue.LOGIN_ONLY_MAX_DURATION_SECONDS * 1000 -
        queue.LOGIN_ONLY_PIPELINE_RESERVE_MS -
        queue.LOGIN_ONLY_LIFETIME_MARGIN_MS;
      expect(entryDeadline).toBeLessThan(enqueuedAt + queue.LOGIN_ONLY_DEFERRED_MAX_WAIT_MS);
      fixture.dbDelayMs = 0;
      background = flushAfter();
      await vi.advanceTimersByTimeAsync(0);
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 1, dropped: 0 });
      await vi.advanceTimersByTimeAsync(entryDeadline - performance.now() - 1);
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 1, dropped: 0 });
      expect(logs.filter(([line]) => line === queue.LOGIN_ONLY_DEFERRED_OVERFLOW)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await background;
      expect(performance.now()).toBe(entryDeadline);
      expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 0, dropped: 1 });
      expect(logs.filter(([line]) => line === queue.LOGIN_ONLY_DEFERRED_OVERFLOW)).toEqual([
        [queue.LOGIN_ONLY_DEFERRED_OVERFLOW],
      ]);
      expect(fixture.sql).toHaveLength(6);
      expect(fixture.tokens.size).toBe(0);
      expect(sent).toHaveLength(0);
      assertPrivateLogs();
    } finally {
      fixture.dbDelayMs = 0;
      releaseRead();
      release();
      await Promise.all(active);
      await background;
    }
    expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 1 });
  },
);

it("late after entry refuses work without consuming the reserved pipeline lifetime", async () => {
  const life = await import("../../src/coursebuilder/login-only-deferred-work");
  const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const persist = vi.fn(async () => true);
  const deliver = vi.fn();
  await life.withLoginOnlyDeferredWork(async () => {
    life.deferLoginOnlyToken(persist);
    life.deferLoginOnlyDelivery(deliver);
    const latestStart =
      queue.LOGIN_ONLY_MAX_DURATION_SECONDS * 1000 -
      queue.LOGIN_ONLY_PIPELINE_RESERVE_MS -
      queue.LOGIN_ONLY_LIFETIME_MARGIN_MS;
    await vi.advanceTimersByTimeAsync(latestStart + 1);
  });
  await flushAfter();
  expect(persist).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
  expect(fixture.sql).toEqual([]);
  expect(queue.getLoginOnlyDeferredWorkStats().dropped).toBe(1);
  expect(logs).toEqual([[queue.LOGIN_ONLY_DEFERRED_OVERFLOW]]);
});

it("route and own-form action statically configure the same 300-second after lifetime", async () => {
  const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
  const { getAppPageStaticInfo } = await import("next/dist/build/analysis/get-page-static-info");
  const { loadBindings } = await import("next/dist/build/swc");
  await loadBindings();
  const info = await Promise.all(
    [
      ["../../src/app/api/auth/[...nextauth]/route.ts", "/api/auth/[...nextauth]"],
      ["../../src/app/login/page.tsx", "/login"],
      // Their buttons email somebody, most of them after the answer.
      ["../../src/app/pricing/page.tsx", "/pricing"],
      ["../../src/app/signup/checkout/page.tsx", "/signup/checkout"],
      ["../../src/app/team/invite/[token]/page.tsx", "/team/invite/[token]"],
      ["../../src/app/team/page.tsx", "/team"],
    ].map(async ([source, page]) => {
      if (!source || !page) throw new Error("Missing duration probe source");
      // The installed App analyzer ignores pageType, but its shared d.ts
      // requires an ambient const enum forbidden by verbatimModuleSyntax.
      // Treat that internal JS boundary as unknown and validate its result.
      const result: unknown = await Reflect.apply(getAppPageStaticInfo, undefined, [
        {
          pageFilePath: fileURLToPath(new URL(source, import.meta.url)),
          nextConfig: { cacheComponents: true },
          isDev: false,
          page,
        },
      ]);
      return z.object({ maxDuration: z.number() }).parse(result);
    }),
  );
  expect(info.map((result) => result.maxDuration)).toEqual(
    Array.from({ length: 6 }, () => queue.LOGIN_ONLY_MAX_DURATION_SECONDS),
  );
});

it("cached foreground clients and captured methods cannot be used after acknowledgment", async () => {
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  const { AUTH_QUERY_FINGERPRINTS } = await import("../../src/db/auth-query-fingerprints");
  const { withLoginOnlyDeferredWork, deferLoginOnlyToken, deferLoginOnlyDelivery } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  let guarded = false;
  await withLoginOnlyDeferredWork(async () => {
    const foreground = getAuthMysqlPool("request");
    const poolBeforeAck = foreground.pool;
    const connectionBeforeAck = await foreground.getConnection();
    const query = foreground.query.bind(foreground);
    const execute = foreground.execute.bind(foreground);
    const acquire = foreground.getConnection.bind(foreground);
    expect(poolBeforeAck).toBe(foreground);
    expect(Reflect.get(connectionBeforeAck, "connection")).toBeUndefined();
    expect(Reflect.get(foreground, "on")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(foreground, "pool")?.value).toBeUndefined();
    deferLoginOnlyToken(async () => {
      expect(() => getAuthMysqlPool("request")).toThrow("acknowledgment boundary");
      for (const operation of [
        () => poolBeforeAck.query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["synthetic", 1]),
        () =>
          connectionBeforeAck.query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["synthetic", 1]),
        () => connectionBeforeAck.commit(),
        () => query(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["synthetic", 1]),
        () => execute(AUTH_QUERY_FINGERPRINTS.suppressionByHash, ["synthetic", 1]),
      ])
        expect(operation).toThrow("acknowledgment boundary");
      await expect(acquire()).rejects.toThrow("acknowledgment boundary");
      connectionBeforeAck.release();
      guarded = true;
      return false;
    });
    deferLoginOnlyDelivery(() => {
      throw new Error("Unexpected delivery");
    });
  });
  await flushAfter();
  expect(guarded).toBe(true);
  expect(fixture.sql).toEqual([]);
  expect(logs).toEqual([]);
});

it.each(["abort", "stall"])("all 50 slots return after %s with no writes or mail", async (mode) => {
  await request("csrf");
  const { NextRequest } = await import("next/server");
  const route = await import("../../src/app/api/auth/[...nextauth]/route");
  const { admitLoginOnlyRequest } =
    await import("../../src/coursebuilder/login-only-response-floor");
  const { LOGIN_ONLY_BODY_TIMEOUT_MS } =
    await import("../../src/coursebuilder/login-only-request-body");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const controllers = Array.from({ length: 50 }, () => new AbortController());
  const cancelled = vi.fn();
  fixture.sql.length = 0;
  const requests = controllers.map((controller) =>
    route.POST(
      new NextRequest(`${BASE}/api/auth/signin/postmark`, {
        method: "POST",
        signal: controller.signal,
        body: new ReadableStream<Uint8Array>({ cancel: cancelled }),
      }),
    ),
  );
  expect(admitLoginOnlyRequest()).toBeNull();
  if (mode === "abort") controllers.forEach((controller) => controller.abort());
  const deadline =
    mode === "abort"
      ? LOGIN_ONLY_RESPONSE_FLOOR_MS
      : Math.ceil(LOGIN_ONLY_BODY_TIMEOUT_MS / LOGIN_ONLY_RESPONSE_FLOOR_MS) *
        LOGIN_ONLY_RESPONSE_FLOOR_MS;
  await vi.advanceTimersByTimeAsync(deadline);
  const responses = await Promise.all(requests);
  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 50 }, () => (mode === "abort" ? 499 : 408)),
  );
  expect(cancelled).toHaveBeenCalledTimes(50);
  expect(fixture.sql).toEqual([]);
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
  const released = Array.from({ length: 50 }, () => admitLoginOnlyRequest());
  expect(released.every(Boolean)).toBe(true);
  const waiting = Promise.all(released.map((finish) => (finish ? finish() : Promise.resolve())));
  await vi.advanceTimersByTimeAsync(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  await waiting;
});
it("an abort after acknowledgment cannot discard committed delivery work", async () => {
  const controller = new AbortController();
  const csrf: unknown = await (await request("csrf")).json();
  const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof token !== "string") throw new Error("Missing CSRF");
  await request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email: MEMBER, csrfToken: token }),
    signal: controller.signal,
    flushAfter: false,
  });
  expect(fixture.tokens.size).toBe(0);
  controller.abort();
  await flushAfter();
  expect(fixture.tokens.size).toBe(2);
  expect(sent).toHaveLength(1);
});
it("a replacement identity before deferred persistence gets neither token nor mail", async () => {
  await signIn(MEMBER, false);
  const user = fixture.users.get("existing");
  if (!user) throw new Error("Missing fixture");
  fixture.users.set("existing", { ...user, id: "replacement-id" });
  await flushAfter();
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
});
it("token writes cannot run outside the deferred phase", async () => {
  const { createLoginOnlyToken } = await import("../../src/server/login-only-token");
  fixture.sql.length = 0;
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  await withLoginOnlyRequestPhase(async () => {
    await expect(
      createLoginOnlyToken(
        { identifier: MEMBER, token: "synthetic", expires: new Date() },
        "existing",
        getAuthMysqlPool("request"),
      ),
    ).rejects.toThrow("requires deferred work");
  });
  expect(fixture.sql).toEqual([]);
});
it("an abort during the response bucket discards deferred issuance", async () => {
  const controller = new AbortController();
  const csrf: unknown = await (await request("csrf")).json();
  const token = csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : null;
  if (typeof token !== "string") throw new Error("Missing CSRF");
  const floor = await import("../../src/coursebuilder/login-only-response-floor");
  const admit = floor.admitLoginOnlyRequest;
  let enter = fixture.onTokenInsert;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  vi.spyOn(floor, "admitLoginOnlyRequest").mockImplementation(() => {
    const finish = admit();
    return finish
      ? () => {
          enter();
          return finish();
        }
      : null;
  });
  const response = request("signin/postmark", {
    method: "POST",
    body: new URLSearchParams({ email: MEMBER, csrfToken: token }),
    signal: controller.signal,
    flushAfter: false,
  });
  await entered;
  // Abort only after the operation completes and before its padded ack. This
  // barrier is a lifecycle event, not a sleep or an identity-based condition.
  expect(fixture.sql.filter(({ sql }) => sql.startsWith("select "))).toHaveLength(6);
  expect(fixture.tokens.size).toBe(0);
  controller.abort();
  await response;
  await flushAfter();
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
});
for (const entry of ["public", "own form"] as const)
  it(`${entry}: a member gets three sign-in links in 15 minutes, the last still works, and the page never changes`, async () => {
    const ask = async (email = MEMBER) => {
      const answer =
        entry === "public" ? (await signIn(email)).headers.get("location") : await ownForm(email);
      await flushAfter();
      return answer;
    };
    const first = await ask();
    const others = [await ask(MEMBER.toUpperCase()), await ask()];
    expect(sent).toHaveLength(3);
    const link = capturedLink();
    expect(logs).toEqual([]);
    // One too many: the same answer, no mail and no new link.
    const { size } = fixture.tokens;
    others.push(await ask());
    expect(sent).toHaveLength(3);
    expect(fixture.tokens.size).toBe(size);
    for (const other of others) expect(other).toEqual(first);
    expect(logs).toEqual([
      ['[egghead-subscriptions] warning=email-limit-reached {"kind":"signin"}'],
      notSent("limit"),
    ]);
    // An address with no account leaves nothing behind.
    await ask(UNKNOWN);
    const identifiers = new Set([...fixture.marks.values()].map((mark) => mark.identifier));
    expect([...identifiers]).toEqual([`signin-link-send:${await suppressionHmac(MEMBER, KEY)}`]);
    await request(link);
    expect(await (await request("session")).json()).toMatchObject({ user: { id: "existing" } });
    // A slot frees up as it expires.
    for (const mark of fixture.marks.values()) mark.expires = new Date(0);
    await ask();
    expect(sent).toHaveLength(4);
    assertPrivateLogs();
  });
for (const entry of ["public", "own form"] as const) {
  const ask = async (email: string) =>
    entry === "public"
      ? (await signIn(email, false)).headers.get("location")
      : await ownForm(email, false);

  it(`${entry}: a request that sends no email logs why, once and only after the answer`, async () => {
    const member = await ask(MEMBER);
    await flushAfter();
    expect(sent).toHaveLength(1);
    expect(logs).toEqual([]);

    expect(await ask(UNKNOWN)).toEqual(member);
    expect(logs).toEqual([]);
    await flushAfter();
    expect(logs).toEqual([notSent("no_account")]);

    // Blocked says nothing about an account: the first address has none.
    fixture.suppressed.add(await suppressionHmac(UNKNOWN, KEY));
    fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    const blocked = async (email: string) => {
      logs.length = 0;
      expect(await ask(email)).toEqual(member);
      expect(logs).toEqual([]);
      await flushAfter();
      expect(logs).toEqual([notSent("blocked")]);
    };
    await blocked(UNKNOWN);
    await blocked(MEMBER);
    expect(sent).toHaveLength(1);
    assertPrivateLogs();
  });

  it(`${entry}: a member blocked or gone between the answer and the email is logged too`, async () => {
    await ask(MEMBER);
    fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    await flushAfter();
    expect(logs).toEqual([notSent("blocked")]);
    fixture.suppressed.clear();
    logs.length = 0;
    await ask(MEMBER);
    fixture.users.clear();
    await flushAfter();
    expect(logs).toEqual([notSent("no_account")]);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  });

  it(`${entry}: an address that only looks like the stored one counts as no account, blocked or not`, async () => {
    // MySQL finds this account for the plain spelling too; the lookup drops it.
    const stored = MEMBER.replace(/[aeiou]/, "\u00e9");
    expect(stored).not.toBe(MEMBER);
    const user = fixture.users.get("existing");
    if (!user) throw new Error("Missing synthetic member");
    fixture.users.set("existing", { ...user, email: stored, alsoFoundAs: MEMBER });
    await ask(MEMBER);
    await flushAfter();
    expect(logs).toEqual([notSent("no_account")]);
    fixture.suppressed.add(await suppressionHmac(stored, KEY));
    logs.length = 0;
    await ask(MEMBER);
    await flushAfter();
    expect(logs).toEqual([notSent("no_account")]);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  });

  it(`${entry}: an account replaced between the answer and the email counts as no account`, async () => {
    await ask(MEMBER);
    const user = fixture.users.get("existing");
    if (!user) throw new Error("Missing synthetic member");
    fixture.users.clear();
    fixture.users.set("replacement", { ...user, id: "replacement" });
    await flushAfter();
    expect(logs).toEqual([notSent("no_account")]);
    expect(sent).toHaveLength(0);
    assertPrivateLogs();
  });

  it(`${entry}: a failed read keeps its own line and gives no reason`, async () => {
    fixture.failSql = true;
    await ask(MEMBER);
    await flushAfter();
    expect(logs).toContainEqual(["[auth] Login-only identity lookup failed"]);
    expect(inspect(logs)).not.toContain("signin_email_not_sent");
    assertPrivateLogs();
  });
}
it("a logger that throws changes nothing about a request without an email", async () => {
  vi.mocked(console.info).mockImplementation(() => {
    throw new Error("logger");
  });
  const response = await signIn(UNKNOWN);
  expect(response.headers.get("location")).toBe(
    `${BASE}/api/auth/verify-request?provider=postmark&type=email`,
  );
  expect(console.info).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(0);
  expect(logs).toEqual([]);
});
it("a sign-in link still goes out when the limit can't be read", async () => {
  fixture.failMarks = true;
  await signIn(MEMBER);
  expect(sent).toHaveLength(1);
  expect(logs).toEqual([
    ['[egghead-subscriptions] warning=email-limit-unavailable {"kind":"signin"}'],
  ]);
  assertPrivateLogs();
});
it("binding insertion failure rolls back the ordinary token and keeps its fixed signal", async () => {
  fixture.failBindingInsert = true;
  await signIn(MEMBER, false);
  expect(fixture.tokens.size).toBe(0);
  expect(logs).toEqual([]);
  expect(sent).toHaveLength(0);
  await flushAfter();
  expect(fixture.tokens.size).toBe(0);
  expect(sent).toHaveLength(0);
  expect(logs.filter((args) => args[0] === "[auth] Login-only token persistence failed")).toEqual([
    ["[auth] Login-only token persistence failed"],
  ]);
  await noSession();
  assertPrivateLogs();
});
it("the non-email binding row cannot be presented as a sign-in token", async () => {
  await signIn(MEMBER);
  const link = capturedLink();
  const binding = [...fixture.tokens.values()].find((row) => row["identifier"] !== MEMBER);
  if (typeof binding?.["identifier"] !== "string" || typeof binding["token"] !== "string")
    throw new Error("Missing synthetic binding");
  expect(binding["identifier"]).not.toContain("@");
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  await expect(
    authConfig.adapter?.useVerificationToken?.({
      identifier: binding["identifier"],
      token: binding["token"],
    }),
  ).resolves.toBeNull();
  const forged = new URL(link);
  forged.searchParams.set("email", binding["identifier"]);
  forged.searchParams.set("token", binding["token"]);
  await request(forged.href);
  await noSession();
  expect(fixture.tokens.size).toBe(2);
  await request(link);
  expect(fixture.sessions.size).toBe(1);
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});
it.each([
  {
    deployment: "preview",
    runtime: "production",
    flag: "1",
    recipient: "sec-test+eh-after@qa.ratking.sh",
    outcome: "failure",
  },
  {
    deployment: undefined,
    runtime: "local",
    flag: "1",
    recipient: "sec-test+eh-after@qa.ratking.sh",
    outcome: "failure",
  },
  {
    deployment: "production",
    runtime: "production",
    flag: "1",
    recipient: "sec-test+eh-after@qa.ratking.sh",
    outcome: "refused",
  },
  {
    deployment: "preview",
    runtime: "production",
    flag: undefined,
    recipient: "sec-test+eh-after@qa.ratking.sh",
    outcome: "sent",
  },
  {
    deployment: "preview",
    runtime: "production",
    flag: "1",
    recipient: MEMBER,
    outcome: "nonfixture",
  },
  {
    deployment: "preview",
    runtime: "production",
    flag: undefined,
    recipient: MEMBER,
    outcome: "sent",
  },
  {
    deployment: undefined,
    runtime: "production",
    flag: "1",
    recipient: "sec-test+eh-after@qa.ratking.sh",
    outcome: "refused",
  },
  {
    deployment: "preview",
    runtime: "production",
    flag: "1",
    recipient: "sec-test+eh-after@other.example.test",
    outcome: "nonfixture",
  },
])(
  "synthetic failure probe $deployment/$runtime/$flag/$recipient: $outcome",
  async ({ deployment, runtime, flag, recipient, outcome }) => {
    vi.stubEnv("VERCEL_ENV", deployment);
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_FORCE_SYNTHETIC_SEND_FAILURE", flag);
    const { refuseSyntheticLoginOnlyDelivery } =
      await import("../../src/coursebuilder/email-delivery");
    const fetchEmail = vi.fn(async () => Response.json({ MessageID: "synthetic" }));
    vi.stubGlobal("fetch", fetchEmail);
    const result = refuseSyntheticLoginOnlyDelivery(recipient);
    // This guard is not a sender. The real provider ordering/failure is proved
    // by the deferred sign-in tests; disabled probing grants no HTTP itself.
    if (outcome === "sent") {
      await expect(result).resolves.toBeUndefined();
      expect(fetchEmail).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toThrow(
        outcome === "failure"
          ? "Synthetic mail delivery failure"
          : outcome === "nonfixture"
            ? "Synthetic mail probe requires a fixture address"
            : "Synthetic mail probe is unavailable",
      );
      expect(fetchEmail).not.toHaveBeenCalled();
    }
  },
);
it("a legacy token without a bound user id refuses and is burned", async () => {
  await signIn(MEMBER);
  const link = capturedLink();
  for (const key of fixture.tokens.keys()) if (key !== MEMBER) fixture.tokens.delete(key);
  await request(link);
  await noSession();
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});
it("unknown requests and an already-issued now-unknown callback cannot mail or create a session", async () => {
  await signIn(UNKNOWN);
  expect(sent).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  await signIn(MEMBER);
  const link = capturedLink();
  sent.length = 0;
  fixture.users.clear();
  await request(link);
  expect(sent).toHaveLength(0);
  await noSession();
  expect(fixture.users.size).toBe(0);
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});
it("suppressed requests and a link issued before suppression cannot send, reclaim or authenticate", async () => {
  await signIn(MEMBER);
  const link = capturedLink();
  sent.length = 0;
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  await signIn(MEMBER);
  await request(link);
  expect(sent).toHaveLength(0);
  await noSession();
  expect(fixture.suppressed.size).toBe(1);
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});
async function ownForm(
  email: string,
  runAfter = true,
  callbackUrl = "/profile",
  suppliedForm?: FormData,
) {
  const { actionAsyncStorage } =
    await import("next/dist/server/app-render/action-async-storage.external");
  const { isRedirectError } = await import("next/dist/client/components/redirect-error");
  const { signInEmailAction } = await import("../../src/server/self-service-sign-in");
  const form = suppliedForm ?? new FormData();
  form.set("email", email);
  try {
    return await actionAsyncStorage.run({ isAction: true }, () =>
      signInEmailAction(callbackUrl, form),
    );
  } catch (error) {
    // Server action redirects and Auth.js access refusals are expected outcomes.
    if (isRedirectError(error)) return { redirect: error.digest };
    if (error instanceof Error && error.message === "Login-only sign-in failed")
      return { error: error.message };
    throw error;
  } finally {
    if (runAfter) await flushAfter();
  }
}
function outwardCookies(values: string[]) {
  return values.map((value) => {
    const [pair = ""] = value.split(";");
    const separator = pair.indexOf("=");
    if (!pair.slice(0, separator).endsWith("authjs.csrf-token")) return value;
    // Only the random CSRF token/hash varies; all other cookie values and
    // attributes compare exactly, so masking cannot hide identity markers.
    expect(decodeURIComponent(pair.slice(separator + 1))).toMatch(/^[a-f0-9]{64}\|[a-f0-9]{64}$/);
    return value.replace(/=[^;]*/, "=<csrf-nonce>");
  });
}
it.each([
  ["public", "healthy"],
  ["own-form", "healthy"],
  ["public", "provider"],
  ["own-form", "provider"],
  ["public", "sql"],
  ["own-form", "sql"],
  ["public", "token-store"],
  ["own-form", "token-store"],
])(
  "%s %s: member, unknown and suppressed requests have the same outward response",
  async (surface, failure) => {
    providerFails = failure === "provider";
    fixture.failSql = failure === "sql";
    fixture.failTokenInsert = failure === "token-store";
    async function outcome(identity: "member" | "unknown" | "suppressed") {
      fixture.cookies.clear();
      fixture.responseHeaders.delete("set-cookie");
      fixture.tokens.clear();
      fixture.suppressed.clear();
      sent.length = 0;
      if (identity === "suppressed") fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
      const email = identity === "unknown" ? UNKNOWN : MEMBER;
      let result: unknown;
      if (surface === "public") {
        const response = await signIn(email);
        result = {
          status: response.status,
          headers: [...response.headers].filter(([name]) => name !== "set-cookie"),
          body: await response.text(),
          cookies: outwardCookies(response.headers.getSetCookie()),
        };
      } else {
        result = {
          result: await ownForm(email),
          cookies: outwardCookies(fixture.responseHeaders.getSetCookie()),
        };
      }
      expect(sent.length).toBe(identity === "member" && failure === "healthy" ? 1 : 0);
      expect(fixture.tokens.size).toBe(
        identity === "member" && (failure === "healthy" || failure === "provider") ? 2 : 0,
      );
      expect(fixture.sessions.size).toBe(0);
      return result;
    }
    // These share an isolated fixture: exercise each state sequentially.
    const outcomes = [
      await outcome("member"),
      await outcome("unknown"),
      await outcome("suppressed"),
    ];
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
    if (failure === "provider") {
      const signals = logs.filter((args) =>
        String(args[0]).startsWith("[auth] Login-only email delivery failed"),
      );
      expect(signals).toEqual([
        ["[auth] Login-only email delivery failed cause=unanswered alert=signin-email-not-sent"],
      ]);
    }
    if (failure === "token-store") {
      expect(
        logs.filter((args) => args[0] === "[auth] Login-only token persistence failed"),
      ).toEqual([["[auth] Login-only token persistence failed"]]);
    }
    assertPrivateLogs();
  },
);
it("canary suppression is authoritative on the primary auth pool even if the reader is stale", async () => {
  fixture.staleReader = true;
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  await signIn(MEMBER);
  expect(sent).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  const reads = fixture.sql.filter((query) => query.sql.includes("egghead_ErasureSuppression"));
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((query) => !query.reader)).toBe(true);
  expect(fixture.pools.find((pool) => pool.user === "auth")?.database).toBe("@primary");
  assertPrivateLogs();
});
it("the assembled own form signs in only an existing identity and never reclaims suppression", async () => {
  await ownForm(UNKNOWN);
  expect(sent).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  await ownForm(MEMBER);
  expect(sent).toHaveLength(1);
  const link = capturedLink();
  sent.length = 0;
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  await ownForm(MEMBER);
  await request(link);
  expect(sent).toHaveLength(0);
  await noSession();
  expect(fixture.suppressed.size).toBe(1);
  expect(
    fixture.sql.some((q) => /update `egghead_ErasureSuppression`|SelfSignIn/i.test(q.sql)),
  ).toBe(false);
  assertPrivateLogs();
});
it("storage rejects creation and a disappearing user cannot register during callback", async () => {
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  await expect(
    authConfig.adapter?.createUser?.({
      id: "must-not-be-created",
      email: UNKNOWN,
      emailVerified: null,
    }),
  ).rejects.toThrow();
  await signIn(MEMBER);
  fixture.disappearOnConsume = true;
  await request(capturedLink());
  await noSession();
  expect(fixture.users.size).toBe(0);
  assertPrivateLogs();
});
it.each([
  "AUTH_SECRET",
  "AUTH_DATABASE_URL",
  "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
  "SEND_EMAILS",
  "POSTMARK_API_KEY",
  "POSTMARK_FROM_EMAIL",
])("missing %s refuses before delivery and leaks no auth material", async (name) => {
  vi.stubEnv(name, undefined);
  if (name === "AUTH_SECRET") {
    expect((await request("csrf")).status).toBe(500);
  } else await signIn(MEMBER);
  expect(sent).toHaveLength(0);
  expect(fixture.sessions.size).toBe(0);
  assertPrivateLogs();
});
it.each(["sql", "provider"])(
  "%s errors stay closed and do not log addresses/links",
  async (where) => {
    fixture.failSql = where === "sql";
    providerFails = where === "provider";
    await signIn(MEMBER);
    expect(fixture.sessions.size).toBe(0);
    assertPrivateLogs();
  },
);
it("a newly suppressed existing session is no longer readable without revoking its row", async () => {
  await signIn(MEMBER);
  await request(capturedLink());
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  expect(await (await request("session")).json()).toBeNull();
  expect(fixture.sessions.size).toBe(1);
  assertPrivateLogs();
});
it("the own form closes SQL/provider causes before the server-action error surface", async () => {
  fixture.failSql = true;
  await ownForm(MEMBER);
  assertPrivateLogs();
  fixture.failSql = false;
  providerFails = true;
  await ownForm(MEMBER);
  assertPrivateLogs();
  expect(fixture.sessions.size).toBe(0);
});
it("accepts a login writer with the reader’s implicit MySQL port spelled out", async () => {
  vi.stubEnv("AUTH_DATABASE_URL", "mysql://auth:synthetic@aws.connect.psdb.cloud:3306/egghead");
  await signIn(MEMBER);
  expect(sent).toHaveLength(1);
});
it.each([
  "mysql://auth:synthetic@aws.connect.psdb.cloud:3307/egghead",
  "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
  "mysql://auth:synthetic@other.connect.psdb.cloud/egghead",
  "mysql://auth:synthetic@aws.connect.psdb.cloud/other",
])("the writer refuses reader identity reuse or wrong target %s", async (writer) => {
  vi.stubEnv("AUTH_DATABASE_URL", writer);
  await signIn(MEMBER);
  expect(sent).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  assertPrivateLogs();
});
it("local-on-Vercel cannot open the production canary", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("DATABASE_URL", "mysql://reader@127.0.0.1:3307/canary_test");
  vi.stubEnv("VERCEL", "1");
  const { isLoginOnlyCanary } = await import("../../src/coursebuilder/login-only-canary");
  expect(isLoginOnlyCanary()).toBe(false);
  expect((await request("providers")).status).toBe(404);
});
it("claims a stored exact token once at the selected storage boundary", async () => {
  await signIn(MEMBER);
  const token = fixture.tokens.get(MEMBER)?.["token"];
  if (typeof token !== "string") throw new Error("Missing stored synthetic token");
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  await expect(
    authConfig.adapter?.useVerificationToken?.({ identifier: MEMBER, token }),
  ).rejects.toThrow("acknowledgment boundary");
  await withLoginOnlyRequestPhase(async () => {
    await expect(
      authConfig.adapter?.useVerificationToken?.({ identifier: MEMBER, token }),
    ).resolves.toMatchObject({ identifier: MEMBER, token });
    await expect(
      authConfig.adapter?.useVerificationToken?.({ identifier: MEMBER, token }),
    ).resolves.toBeNull();
  });
});
it.each([undefined, "0", "true", " 1"])(
  "off or malformed flag %s preserves standard behavior",
  async (flag) => {
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", flag);
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    // Standard mode logs value-free too (auth-logger-redact): every level set, so
    // Auth.js never falls back to its default logger, and the line is standard's own.
    expect(Object.keys(authConfig.logger ?? {}).toSorted()).toEqual(["debug", "error", "warn"]);
    // Every argument of every call, not just the first (r1 Sol finding).
    const lines: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args);
    });
    try {
      authConfig.logger?.error?.(new Error(`failed for ${MEMBER}`));
    } finally {
      spy.mockRestore();
    }
    expect(lines).toEqual([["[auth] Authentication failed type=unknown"]]);
    expect(Object.keys(await (await request("providers")).json())).toEqual(["github", "postmark"]);
    const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
    expect(Object.getOwnPropertyDescriptor(authConfig.adapter ?? {}, "createUser")?.value).toBe(
      Object.getOwnPropertyDescriptor(getCourseBuilderAdapter(), "createUser")?.value,
    );
  },
);
it("beta ignores the production canary flag and retains its own opt-in", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
  const { isLoginOnlyCanary } = await import("../../src/coursebuilder/login-only-canary");
  expect(isLoginOnlyCanary()).toBe(false);
  expect((await request("providers")).status).toBe(404);
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.resetModules();
  expect(Object.keys(await (await request("providers")).json())).toEqual(["github", "postmark"]);
});

// Native signup sign-in links (CB signup slice 2): a consumed link mints a
// login-only pair in the request phase and runs the real Auth.js callback.
const LINK_SECRET = "S".repeat(43);
const RESUME = "/pricing?checkout=individual&resume=1";
async function seedSignInLink(
  options: { secret?: string; expires?: string; userId?: string } = {},
) {
  const { signInLinkIdentifier } = await import("../../src/signup/signin-link");
  const identifier = signInLinkIdentifier(options.secret ?? LINK_SECRET);
  fixture.tokens.set(identifier, {
    identifier,
    token: options.userId ?? "existing",
    expires: options.expires ?? "2099-01-01 00:00:00.000",
    createdAt: new Date(),
  });
  return identifier;
}
async function clickSignInLink(
  options: {
    secret?: string;
    origin?: string | null;
    next?: string;
    requestBase?: string;
    /** The form of a link that brings an old account back, instead of a secret. */
    form?: URLSearchParams;
  } = {},
  path = "/signin/link/continue",
): Promise<Response> {
  const { NextRequest } = await import("next/server");
  const { handleSignInLinkPost } = await import("../../src/signup/signin-link-click");
  const cookie = [...fixture.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  const origin = options.origin === undefined ? BASE : options.origin;
  const response = await handleSignInLinkPost(
    new NextRequest(`${options.requestBase ?? BASE}${path}`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        ...(origin ? { origin } : {}),
      },
      body:
        options.form ??
        new URLSearchParams({ t: options.secret ?? LINK_SECRET, next: options.next ?? RESUME }),
    }),
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  for (const header of response.headers.getSetCookie()) {
    const first = header.split(";")[0];
    const index = first?.indexOf("=") ?? -1;
    if (first && index > 0) fixture.cookies.set(first.slice(0, index), first.slice(index + 1));
  }
  // The browser posts the same form again, to the address in the answer.
  const again = response.status === 307 ? response.headers.get("location") : null;
  if (again && path.includes("again=")) throw new Error("Sent back twice");
  return again ? clickSignInLink(options, again) : response;
}
/** A Set-Cookie header without its value: name and every attribute. */
function sessionCookieShape(response: Response) {
  const header = response.headers.getSetCookie().find((value) => value.includes("session-token="));
  if (!header) throw new Error("Missing session cookie");
  const [pair = "", ...attributes] = header.split(";").map((part) => part.trim());
  return {
    name: pair.slice(0, pair.indexOf("=")),
    attributes: attributes.filter((part) => !/^expires=/i.test(part)).toSorted(),
  };
}

it("native signup link: the real callback signs in once, with the normal callback's cookie", async () => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  await signIn(MEMBER);
  const normal = sessionCookieShape(await request(capturedLink()));
  fixture.cookies.clear();
  fixture.sessions.clear();
  const linkRow = await seedSignInLink();
  const click = await clickSignInLink();
  expect(click.status).toBe(302);
  expect(click.headers.get("location")).toBe(`${BASE}${RESUME}`);
  expect(sessionCookieShape(click)).toEqual(normal);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
  expect(fixture.tokens.has(linkRow)).toBe(false);
  expect(fixture.tokens.size).toBe(0);
  expect(fixture.sessions.size).toBe(1);
  expect(sent).toHaveLength(1);
  // The response never carries the address or minted token.
  expect(click.headers.get("location")).not.toContain("token=");
  fixture.cookies.clear();
  const replay = await clickSignInLink();
  expect(replay.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(fixture.sessions.size).toBe(1);
  const { AUTH_QUERY_FINGERPRINTS } = await import("../../src/db/auth-query-fingerprints");
  const reviewed = new Set<string>(Object.values(AUTH_QUERY_FINGERPRINTS));
  expect(fixture.sql.filter((q) => !q.reader).every((q) => reviewed.has(q.sql))).toBe(true);
  expect(fixture.sql.some((q) => q.deferredPool)).toBe(true);
  assertPrivateLogs();
});
// The native sign-in link and its click share one origin source,
// runtimeSignInOrigin, whatever the request's own host (PR 231). Both are
// the production wiring: the welcome's runtime deps (only the send is
// captured) and the click handler's default origin.
const SIGNIN_SITE = "https://www.site.example.test";
async function welcomeLink() {
  const { sendNativeSignupWelcome, runtimeNativeSignupWelcomeDeps } =
    await import("../../src/signup/native-signup-welcome");
  const mail: string[] = [];
  expect(
    await sendNativeSignupWelcome("existing", {
      ...runtimeNativeSignupWelcomeDeps(),
      send: async (email) => {
        mail.push(email.text);
      },
    }),
  ).toBe("sent");
  return new URL(/https:\S+/.exec(mail[0] ?? "")?.[0] ?? "");
}
it("native sign-in: with AUTH_URL set, the link and its click both use it, not the site URL", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", SIGNIN_SITE);
  const link = await welcomeLink();
  expect(link.origin).toBe(BASE);
  const params = { secret: linkCodeIn(link.hash) ?? "", next: "/" };
  // The site URL's origin is not the configured one: refused before anything.
  const wrong = await clickSignInLink({ ...params, origin: SIGNIN_SITE });
  expect(wrong.status).toBe(403);
  expect(fixture.tokens.size).toBe(1);
  const click = await clickSignInLink({ ...params, origin: link.origin });
  expect(click.headers.get("location")).toBe(`${BASE}/`);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
});
it("native sign-in: with no Auth.js URL, the emailed link signs in through the production handler on the site URL", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", SIGNIN_SITE);
  vi.stubEnv("AUTH_URL", undefined);
  vi.stubEnv("NEXTAUTH_URL", undefined);
  const link = await welcomeLink();
  expect(link.origin).toBe(SIGNIN_SITE);
  const params = { secret: linkCodeIn(link.hash) ?? "", next: "/" };
  // A request on another host with its own origin is refused before
  // anything is read: no request-derived trust.
  const internal = await clickSignInLink({ ...params, origin: BASE, requestBase: BASE });
  expect(internal.status).toBe(403);
  expect(fixture.tokens.size).toBe(1);
  // The emailed link's real secret, clicked on its own host, ends in a
  // session.
  const click = await clickSignInLink({
    ...params,
    origin: link.origin,
    requestBase: link.origin,
  });
  expect(click.headers.get("location")).toBe(`${SIGNIN_SITE}/`);
  expect(fixture.tokens.size).toBe(0);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
});
it.each([false, true])(
  "native signup welcome signs in the recorded owner once (team %s)",
  async (team) => {
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    const { sendNativeSignupWelcome, runtimeNativeSignupWelcomeDeps } =
      await import("../../src/signup/native-signup-welcome");
    const mail: { to: string; text: string; html: string }[] = [];
    const outcome = await sendNativeSignupWelcome(
      "existing",
      {
        ...runtimeNativeSignupWelcomeDeps(),

        send: async (email) => {
          mail.push({ to: email.to, text: email.text, html: email.html });
        },
      },
      team,
    );
    expect(outcome).toBe("sent");
    expect(mail).toHaveLength(1);
    expect(mail[0]?.to).toBe(MEMBER);
    const link = new URL(/https:\S+/.exec(mail[0]?.text ?? "")?.[0] ?? "");
    expect(link.pathname).toBe("/signin/link");
    expect([...link.searchParams.keys()]).toEqual(["next"]);
    expect(link.href).not.toContain(encodeURIComponent(MEMBER));
    expect(link.href).not.toContain(MEMBER);
    expect(fixture.tokens.size).toBe(1);
    expect(fixture.sessions.size).toBe(0);
    const params = {
      secret: linkCodeIn(link.hash) ?? "",
      next: link.searchParams.get("next") ?? "",
    };
    expect(params.next).toBe(team ? "/team" : "/");
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
    const click = await clickSignInLink(params);
    expect(click.headers.get("location")).toBe(BASE + params.next);
    expect(await (await request("session")).json()).toMatchObject({
      user: { id: "existing", email: MEMBER },
    });
    expect(fixture.tokens.size).toBe(0);
    fixture.cookies.clear();
    expect((await clickSignInLink(params)).headers.get("location")).toBe(
      BASE + "/login?error=Verification",
    );
    expect(fixture.sessions.size).toBe(1);
  },
);
it("native signup welcome: outside constrained auth it logs a fixed line and touches nothing", async () => {
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const { sendNativeSignupWelcome, runtimeNativeSignupWelcomeDeps, SIGNUP_WELCOME_SKIPPED } =
    await import("../../src/signup/native-signup-welcome");
  const send = vi.fn(async () => undefined);
  await expect(
    sendNativeSignupWelcome("existing", { ...runtimeNativeSignupWelcomeDeps(), send }),
  ).resolves.toBe("skipped");
  expect(info.mock.calls).toEqual([[SIGNUP_WELCOME_SKIPPED]]);
  expect(send).not.toHaveBeenCalled();
  expect(fixture.sql).toHaveLength(0);
  expect(fixture.tokens.size).toBe(0);
  info.mockRestore();
});
it("native signup link: a paid buyer's link still signs in while new signups are paused", async () => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  const linkRow = await seedSignInLink();
  const click = await clickSignInLink();
  expect(click.status).toBe(302);
  expect(click.headers.get("location")).toBe(`${BASE}${RESUME}`);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
  expect(fixture.tokens.has(linkRow)).toBe(false);
});
// Sol r2 (auth, unverified): a welcome minted by the real issuance code while
// signup is paused, then redeemed through the real click, still paused.
it("native signup welcome: a link issued and redeemed while signup is paused signs the paid buyer in", async () => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  const { sendNativeSignupWelcome, runtimeNativeSignupWelcomeDeps } =
    await import("../../src/signup/native-signup-welcome");
  const mail: string[] = [];
  const outcome = await sendNativeSignupWelcome("existing", {
    ...runtimeNativeSignupWelcomeDeps(),

    send: async (email) => {
      mail.push(email.text);
    },
  });
  expect(outcome).toBe("sent");
  expect(fixture.tokens.size).toBe(1);
  const link = new URL(/https:\S+/.exec(mail[0] ?? "")?.[0] ?? "");
  const click = await clickSignInLink({
    secret: linkCodeIn(link.hash) ?? "",
    next: link.searchParams.get("next") ?? "",
  });
  expect(click.headers.get("location")).toBe(`${BASE}/`);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: MEMBER },
  });
  expect(fixture.tokens.size).toBe(0);
});
// Sol r2 (auth, unverified), Piston's ruling: a link binds to the CB user id
// it was minted for, never to the mailbox it went to. It lives 24 hours or
// less, and redemption re-reads that user through the erasure-aware path, so
// an address change inside the window signs in the same user under the new
// address; an erased or suppressed user is refused (the cases below).
it("native signup link: after an email change the link signs in the same user id, under the current address", async () => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const linkRow = await seedSignInLink();
  const member = fixture.users.get("existing");
  const changed = "changed-address@example.invalid";
  if (member) member["email"] = changed;
  const click = await clickSignInLink();
  expect(click.status).toBe(302);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "existing", email: changed },
  });
  expect(fixture.tokens.has(linkRow)).toBe(false);
  assertPrivateLogs();
});
// Piston's condition on Sol r1 auth-3: the in-process Auth.js callback URL
// carries the address by design and is never sent, redirected or rendered.
// It must also never be logged.
it("native signup link: the in-process callback URL and its address never reach a log line", async () => {
  // A click that signs in, then one Auth.js refuses inside its own callback.
  await seedSignInLink();
  expect((await clickSignInLink()).status).toBe(302);
  fixture.cookies.clear();
  await seedSignInLink();
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  expect((await clickSignInLink()).headers.get("location")).toBe(
    `${BASE}/login?error=Verification`,
  );
  // Whatever Auth.js hands its logger in this mode, only a fixed line prints.
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  // Auth.js calls its logger through this declared shape, with real arguments.
  const logger: NextAuthConfig["logger"] = authConfig.logger;
  const url = `${BASE}/api/auth/callback/postmark?token=${"t".repeat(64)}&email=${encodeURIComponent(MEMBER)}`;
  const failure = new Error(`Callback failed for ${url}`, { cause: { url, email: MEMBER } });
  logger?.error?.(failure);
  logger?.warn?.("debug-enabled");
  logger?.debug?.(url, { email: MEMBER, url });
  expect(logs.length).toBeGreaterThan(0);
  assertPrivateLogs();
  expect(inspect(logs, { depth: 8 })).not.toContain(encodeURIComponent(MEMBER));
});
/** One request as the browser sends it, and what it answers; nothing follows. */
async function once(method: "GET" | "HEAD" | "POST", url: string, body?: string, origin = BASE) {
  const { NextRequest } = await import("next/server");
  const route = await import("../../src/app/api/auth/[...nextauth]/route");
  const { handleSignInLinkPost } = await import("../../src/signup/signin-link-click");
  const asked = new NextRequest(url, {
    method,
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    ...(body === undefined ? {} : { body }),
  });
  const result: unknown = await (method === "POST"
    ? handleSignInLinkPost(asked)
    : Reflect.apply(route.GET, undefined, [asked]));
  if (!(result instanceof Response)) throw new Error("Expected route response");
  return result;
}
it("a sign-in link's first request, sent up to three times, spends nothing and says the same for any link", async () => {
  await signIn(MEMBER);
  const emailed = capturedLink();
  const linkRow = await seedSignInLink();
  const form = new URLSearchParams({ t: LINK_SECRET, next: RESUME }).toString();
  const button = `${BASE}/signin/link/continue`;
  const { admitLoginOnlyRequest } =
    await import("../../src/coursebuilder/login-only-response-floor");
  const tokens = [...fixture.tokens.keys()];
  fixture.sql.length = 0;
  fixture.cookies.clear();
  // Every place for a sign-in is taken, and it answers all the same.
  const places = Array.from({ length: 50 }, () => admitLoginOnlyRequest());
  expect(admitLoginOnlyRequest()).toBeNull();
  const query = emailed.slice(emailed.indexOf("?"));
  const invented = `?token=invalid&email=${encodeURIComponent(UNKNOWN)}`;
  const cases = [
    ["GET", emailed, `/api/auth/callback/postmark${query}&again=1`],
    [
      "GET",
      `${BASE}/api/auth/callback/postmark${invented}`,
      `/api/auth/callback/postmark${invented}&again=1`,
    ],
    ["POST", button, "/signin/link/continue?again=1"],
  ] as const;
  const answers = await Promise.all(
    cases.flatMap(([method, url, back]) =>
      [1, 2, 3].map(async () => {
        const answer = await once(method, url, method === "POST" ? form : undefined);
        return [back, answer.headers.get("location"), answer.status, [...answer.headers.keys()]];
      }),
    ),
  );
  for (const [back, location, status, names] of answers) {
    expect(location).toBe(back);
    expect(status).toBe(307);
    expect(names).not.toContain("set-cookie");
  }
  expect(fixture.sql).toEqual([]);
  expect([...fixture.tokens.keys()]).toEqual(tokens);
  expect(fixture.sessions.size).toBe(0);
  await Promise.all(places.map((finish) => finish?.() ?? Promise.resolve()));
  // Another site's form isn't even sent back.
  expect((await once("POST", button, form, "https://evil.example.test")).status).toBe(403);
  // Then each link still works, once.
  expect(tokens).toContain(linkRow);
  expect((await request(emailed)).headers.get("location")).toBe(`${BASE}/profile`);
  fixture.cookies.clear();
  expect((await clickSignInLink()).headers.get("location")).toBe(`${BASE}${RESUME}`);
  expect(fixture.tokens.size).toBe(0);
  expect((await request(emailed)).headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  assertPrivateLogs();
});
it("a sign-in link with the marker already on it works at once, and a HEAD spends nothing", async () => {
  await signIn(MEMBER);
  const emailed = capturedLink();
  const tokens = [...fixture.tokens.keys()];
  const heads = await Promise.all([once("HEAD", emailed), once("HEAD", `${emailed}&again=1`)]);
  expect(heads.map((head) => head.headers.getSetCookie())).toEqual([[], []]);
  expect([...fixture.tokens.keys()]).toEqual(tokens);
  const marked = await once("GET", `${emailed}&again=anything`);
  expect(marked.status).toBe(302);
  expect(marked.headers.get("location")).toBe(`${BASE}/profile`);
  expect(fixture.sessions.size).toBe(1);
  // The button's address the same, as before there was a first request.
  await seedSignInLink();
  const pressed = await once(
    "POST",
    `${BASE}/signin/link/continue?again=1`,
    new URLSearchParams({ t: LINK_SECRET, next: RESUME }).toString(),
  );
  expect(pressed.status).toBe(302);
  expect(pressed.headers.get("location")).toBe(`${BASE}${RESUME}`);
  expect(fixture.sessions.size).toBe(2);
  assertPrivateLogs();
});
it("a sign-in link without its token or its address isn't sent back: it's answered at once", async () => {
  await signIn(MEMBER);
  const tokens = [...fixture.tokens.keys()];
  const links = ["token", "email"].flatMap((name) =>
    [null, ""].map((value) => {
      const link = new URL(capturedLink());
      if (value === null) link.searchParams.delete(name);
      else link.searchParams.set(name, value);
      return link.href;
    }),
  );
  const answers = await Promise.all(links.map((link) => once("GET", link)));
  expect(answers.map(({ status, headers }) => [status, headers.get("location")])).toEqual(
    links.map(() => [302, `${BASE}/login?error=Verification`]),
  );
  expect([...fixture.tokens.keys()]).toEqual(tokens);
  assertPrivateLogs();
});
const LESSON = `${BASE}/lessons/intro?a=1&b=two%20words%26more`;
it.each<[string, (link: URL) => string, string]>([
  [
    "two tokens, of which the last one counts",
    (link) => link.href.replace("?", "?token=earlier&"),
    `${BASE}/profile`,
  ],
  [
    "a slash at the end",
    (link) => link.href.replace("/postmark?", "/postmark/?"),
    `${BASE}/profile`,
  ],
  [
    "an encoded address to go to",
    (link) => {
      link.searchParams.set("callbackUrl", LESSON);
      return link.href;
    },
    LESSON,
  ],
])("a sign-in link with %s comes through the first request unchanged", async (_, change, ends) => {
  await signIn(MEMBER);
  const link = change(new URL(capturedLink()));
  const back = (await once("GET", link)).headers.get("location");
  expect(back).toBe(`/api/auth/callback/postmark${link.slice(link.indexOf("?"))}&again=1`);
  expect(fixture.sessions.size).toBe(0);
  const signedIn = await once("GET", `${BASE}${back}`);
  expect(signedIn.headers.get("location")).toBe(ends);
  expect(fixture.sessions.size).toBe(1);
  assertPrivateLogs();
});
it("PR 172 H8: a stalled sign-in link body times out, frees all 50 slots and burns nothing", async () => {
  const linkRow = await seedSignInLink();
  const { NextRequest } = await import("next/server");
  const { handleSignInLinkPost } = await import("../../src/signup/signin-link-click");
  const { admitLoginOnlyRequest } =
    await import("../../src/coursebuilder/login-only-response-floor");
  const { LOGIN_ONLY_BODY_TIMEOUT_MS } =
    await import("../../src/coursebuilder/login-only-request-body");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const cancelled = vi.fn();
  fixture.sql.length = 0;
  const requests = Array.from({ length: 50 }, () =>
    handleSignInLinkPost(
      new NextRequest(`${BASE}/signin/link/continue?again=1`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: new ReadableStream<Uint8Array>({ cancel: cancelled }),
      }),
    ),
  );
  // Each handler awaits the sign-in origin before taking its slot; settle
  // that without moving the clock. Every slot is held by a body that never
  // arrives.
  await vi.advanceTimersByTimeAsync(0);
  expect(admitLoginOnlyRequest()).toBeNull();
  await vi.advanceTimersByTimeAsync(
    Math.ceil(LOGIN_ONLY_BODY_TIMEOUT_MS / LOGIN_ONLY_RESPONSE_FLOOR_MS) *
      LOGIN_ONLY_RESPONSE_FLOOR_MS,
  );
  const responses = await Promise.all(requests);
  expect(responses.map((response) => response.status)).toEqual(
    Array.from({ length: 50 }, () => 408),
  );
  expect(responses.every((response) => response.headers.get("cache-control") === "no-store")).toBe(
    true,
  );
  expect(cancelled).toHaveBeenCalledTimes(50);
  expect(fixture.sql).toEqual([]);
  expect(fixture.tokens.has(linkRow)).toBe(true);
  expect(fixture.sessions.size).toBe(0);
  const released = Array.from({ length: 50 }, () => admitLoginOnlyRequest());
  expect(released.every(Boolean)).toBe(true);
  const waiting = Promise.all(released.map((finish) => (finish ? finish() : Promise.resolve())));
  await vi.advanceTimersByTimeAsync(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  await waiting;
});

it("native signup link: a cross-site or non-canary click reads and burns nothing", async () => {
  const linkRow = await seedSignInLink();
  expect((await clickSignInLink({ origin: "https://evil.example.test" })).status).toBe(403);
  expect((await clickSignInLink({ origin: null })).status).toBe(403);
  // Nor by setting the marker itself.
  const forged = await clickSignInLink(
    { origin: "https://evil.example.test" },
    "/signin/link/continue?again=1",
  );
  expect(forged.status).toBe(403);
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  expect((await clickSignInLink()).headers.get("location")).toBe(`${BASE}/login`);
  // At once, not after a first request.
  const off = await once("POST", `${BASE}/signin/link/continue`, `t=${LINK_SECRET}`);
  expect(off.headers.get("location")).toBe(`${BASE}/login`);
  expect(fixture.sql).toHaveLength(0);
  expect(fixture.tokens.has(linkRow)).toBe(true);
  expect(fixture.sessions.size).toBe(0);
});
it.each([
  "expired",
  "suppressed",
  "erased",
  "sentinel-id",
  "sentinel-email",
  "malformed",
  "external-next",
])(
  "native signup link: %s is refused by the real path and leaves no usable token",
  async (variant) => {
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    // Sol r1 auth: an actual erasure sentinel row, not a removed one. The
    // reserved id, and a real id carrying the reserved address.
    const { ERASURE_SENTINEL_EMAIL, ERASURE_SENTINEL_USER_ID } =
      await import("@egghead/core/erasure-sentinel");
    const member = fixture.users.get("existing");
    if (variant === "sentinel-id" && member)
      fixture.users.set(ERASURE_SENTINEL_USER_ID, {
        ...member,
        id: ERASURE_SENTINEL_USER_ID,
        email: ERASURE_SENTINEL_EMAIL,
      });
    if (variant === "sentinel-email" && member) member["email"] = ERASURE_SENTINEL_EMAIL;
    const linkRow = await seedSignInLink(
      variant === "expired"
        ? { expires: "2020-01-01 00:00:00.000" }
        : variant === "sentinel-id"
          ? { userId: ERASURE_SENTINEL_USER_ID }
          : {},
    );
    if (variant === "suppressed") fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
    if (variant === "erased") fixture.users.clear();
    const click = await clickSignInLink(
      variant === "malformed"
        ? { secret: "short" }
        : variant === "external-next"
          ? { next: "//evil.example.test/x" }
          : {},
    );
    if (variant === "external-next") {
      expect(click.headers.get("location")).toBe(`${BASE}/`);
      return;
    }
    expect(click.status).toBeGreaterThanOrEqual(300);
    expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
    expect(fixture.sessions.size).toBe(0);
    expect(
      [...fixture.tokens.keys()].filter((key) => key !== linkRow || variant !== "malformed"),
    ).toEqual([]);
    expect(await (await request("session")).json()).toBeNull();
    assertPrivateLogs();
  },
);
it("native signup link: only a consumed link reaches the request-phase mint, and only once", async () => {
  expectTypeOf<{ readonly userId: string }>().not.toMatchTypeOf<ConsumedSignupLink>();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  await seedSignInLink();
  const tokens = await import("../../src/server/login-only-token");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  const now = new Date();
  await withLoginOnlyRequestPhase(async () => {
    const consumed = await tokens.ConsumedSignupLink.consume(LINK_SECRET, now);
    expect(consumed?.userId).toBe("existing");
    if (!consumed) return;
    expect(await tokens.ConsumedSignupLink.consume(LINK_SECRET, now)).toBeNull();
    const copy = structuredClone(consumed);
    await expect(tokens.mintLoginOnlyTokenForConsumedLink(copy, now)).rejects.toThrow(
      "Sign-in link was not consumed",
    );
    // Runtime construction without consuming a link: refused, never registered.
    for (const key of [undefined, Symbol("ConsumedSignupLink"), "existing"])
      expect(() => Reflect.construct(tokens.ConsumedSignupLink, [key, "existing"])).toThrow(
        "Sign-in link was not consumed",
      );
    // A consumed link cannot be retargeted to another user before minting.
    expect(Object.isFrozen(consumed)).toBe(true);
    expect(() => Object.defineProperty(consumed, "userId", { value: "someone-else" })).toThrow(
      TypeError,
    );
    expect(Reflect.set(consumed, "userId", "someone-else")).toBe(false);
    expect(consumed.userId).toBe("existing");
    expect(await tokens.mintLoginOnlyTokenForConsumedLink(consumed, now)).toMatchObject({
      email: MEMBER,
    });
    await expect(tokens.mintLoginOnlyTokenForConsumedLink(consumed, now)).rejects.toThrow(
      "Sign-in link was not consumed",
    );
    // Every other issuance keeps the deferred-only guard.
    await expect(
      tokens.createLoginOnlyToken(
        { identifier: MEMBER, token: "x".repeat(64), expires: new Date(Date.now() + 60_000) },
        "existing",
        (await import("../../src/db/auth-database")).getAuthMysqlPool("request"),
      ),
    ).rejects.toThrow("Token issuance requires deferred work");
  });
  expect(fixture.tokens.size).toBe(2);
});

/** The whole line for what became of an old account's request or button. */
const came = (outcome: string) => [`{"event":"auth.old_account","outcome":"${outcome}"}`];
describe("an old free account that comes back", () => {
  const FAILED = `${BASE}/login?error=Verification`;
  const marks = () => [...fixture.marks.values()].map((mark) => mark.identifier).toSorted();
  const linkRows = () => [...fixture.tokens.keys()].filter((key) => key.startsWith("old-account"));
  const ask = async (email = OLD, callbackUrl = "/lessons/intro?a=1") => {
    const answer = await ownForm(email, false, callbackUrl);
    await flushAfter();
    return answer;
  };
  /** The form on the page that the emailed link opens. */
  const button = () => {
    const link = new URL(capturedLink());
    expect(link.pathname).toBe("/signin/link");
    // What proves it is behind the `#`, so no request and no log of ours has it.
    expect([...link.searchParams.keys()]).toEqual(["next"]);
    return new URLSearchParams({
      a: sealedAddressIn(link.hash) ?? "",
      next: link.searchParams.get("next") ?? "",
    });
  };
  const press = async (form = button()) =>
    (await clickSignInLink({ form })).headers.get("location");

  it("gets the members' email after an answer that is the same as theirs, and one button brings it back", async () => {
    const old = oldAccounts();
    const mail = vi.spyOn(globalThis, "fetch");
    const member = await ownForm(MEMBER, true, "/lessons/intro?a=1");
    expect(sent).toHaveLength(1);
    fixture.marks.clear();
    fixture.tokens.clear();
    const deferred = () => fixture.sql.filter((one) => one.deferredPool).length;
    const before = deferred();
    // Nothing is read for it before the answer, so its timing is a member's too.
    expect(await ownForm(OLD, false, "/lessons/intro?a=1")).toEqual(member);
    expect([old.reads, deferred(), sent.length, logs]).toEqual([[], before, 1, []]);
    await flushAfter();
    expect(logs).toEqual([notSent("no_account"), came("sent")]);
    const emails = mail.mock.calls.map(([, init]) =>
      z
        .object({
          To: z.string(),
          From: z.string(),
          Subject: z.string(),
          TextBody: z.string(),
          HtmlBody: z.string(),
        })
        .parse(JSON.parse(z.string().parse(init?.body))),
    );
    // Word for word the same email, but for the link and the address.
    const plain = emails.map((email) => ({
      ...email,
      To: "",
      TextBody: email.TextBody.replaceAll(/https:\S+/g, "LINK").replaceAll(email.To, "TO"),
      HtmlBody: email.HtmlBody.replaceAll(/https:[^"<\s]+/g, "LINK").replaceAll(email.To, "TO"),
    }));
    expect(emails.map((email) => email.To)).toEqual([MEMBER, OLD]);
    expect(plain[1]).toEqual(plain[0]);
    // Neither the link nor what we store has the address.
    const link = decodeURIComponent(capturedLink());
    expect(link).not.toContain(OLD);
    expect(link).not.toContain(OLD.split("@")[0]);
    const own = await suppressionHmac(OLD, KEY);
    expect(linkRows()).toEqual([`old-account-link:${own}`]);
    const row = fixture.tokens.get(`old-account-link:${own}`);
    expect(row?.["token"]).toMatch(/^[0-9a-f]{64}$/);
    const left = new Date(`${String(row?.["expires"]).replace(" ", "T")}Z`).getTime() - Date.now();
    expect(left).toBeGreaterThan(23.9 * 60 * 60 * 1000);
    expect(left).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    expect(marks()).toEqual([
      `old-account-send:${own}`,
      expect.stringMatching(/^old-account-site:[0-9a-f]{64}$/),
    ]);
    // No account yet, and none until the button.
    expect(fixture.users.has("came-back")).toBe(false);
    logs.length = 0;
    old.reads.length = 0;
    const form = button();
    expect(await press(form)).toBe(`${BASE}/lessons/intro?a=1`);
    expect(old.reads).toEqual([OLD, "payment"]);
    expect(logs).toEqual([came("came_back")]);
    expect(await (await request("session")).json()).toMatchObject({
      user: { id: "came-back", email: OLD },
    });
    expect(fixture.tokens.size).toBe(0);
    // The link worked once.
    expect(await press(form)).toBe(FAILED);
    expect(fixture.sessions.size).toBe(1);
    assertPrivateLogs();
    expect(inspect(logs)).not.toContain(OLD);
  });

  it("the button switches a browser that's signed in to another account, and once used leaves it as it is", async () => {
    oldAccounts();
    await ask();
    const form = button();
    await memberFor(29.5);
    const who = async () => (await request("session")).json();
    const member = { user: { id: "existing", email: MEMBER } };
    const old = { user: { id: "came-back", email: OLD } };
    expect(await who()).toMatchObject(member);
    expect(await press(form)).toBe(`${BASE}/lessons/intro?a=1`);
    expect(await who()).toMatchObject(old);
    // Used, from the member's browser once more.
    await memberFor(29.5);
    expect(await who()).toMatchObject(member);
    expect(await press(form)).toBe(FAILED);
    expect(await who()).toMatchObject(member);
    assertPrivateLogs();
  });

  it("off, everything is as it was: not one more read, no email, and a link already sent is dead", async () => {
    const old = oldAccounts();
    await ask();
    const form = button();
    const trace = async (value: string | undefined) => {
      vi.stubEnv("EGGHEAD_OLD_ACCOUNTS_BACK", value);
      fixture.sql.length = 0;
      logs.length = 0;
      old.reads.length = 0;
      const answer = await ask(UNKNOWN);
      return { answer, sql: fixture.sql.map((one) => one.sql), logs: [...logs], old: old.reads };
    };
    const off = await trace(undefined);
    expect(off.sql.map((sql) => sql.split(" ").slice(0, 1)[0])).toEqual(
      Array.from({ length: 6 }, () => "select"),
    );
    expect([off.logs, off.old]).toEqual([[notSent("no_account")], []]);
    // Only exactly "1" is on.
    await mapInOrder(["", "0", "true"], async (value) => expect(await trace(value)).toEqual(off));
    expect(await ask()).toEqual(off.answer);
    expect([sent.length, old.reads]).toEqual([1, []]);
    // The button reads nothing at all, and the row stays for the sweep.
    fixture.sql.length = 0;
    const rows = linkRows();
    expect(await press(form)).toBe(FAILED);
    expect(fixture.sql).toEqual([]);
    expect([linkRows(), old.reads, fixture.users.size]).toEqual([rows, [], 1]);
    // Off, a usual link goes by its own code, whatever else its form has.
    await seedSignInLink();
    expect(await press(new URLSearchParams({ t: LINK_SECRET, a: "odd", next: "/" }))).toBe(
      `${BASE}/`,
    );
    // On again, the same link works.
    vi.stubEnv("EGGHEAD_OLD_ACCOUNTS_BACK", "1");
    expect(await press(form)).toBe(`${BASE}/lessons/intro?a=1`);
  });

  it("only egghead.io's own form offers it: not the public route, and no other deployment", async () => {
    const old = oldAccounts();
    await signIn(OLD);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", BASE);
    await ask();
    expect(logs).toEqual([notSent("no_account"), notSent("no_account")]);
    expect([sent, old.reads, marks()]).toEqual([[], [], []]);
  });

  it("nobody who types a blocked address can tell, and only its owner hears more, by email", async () => {
    oldAccounts();
    vi.stubEnv("EGGHEAD_BLOCKED_PEOPLE_BACK", "1");
    const asked: unknown[] = [];
    const recorder = (name: string) => async (input: { email: string; next: unknown }) =>
      void asked.push([name, input.email, input.next]);
    vi.doMock("../../src/signup/old-account", () => ({
      sendBlockedAddressLink: recorder("blocked"),
      sendOldAccountLink: recorder("old"),
    }));
    onTestFinished(() => vi.doUnmock("../../src/signup/old-account"));
    /** All that somebody at the form sees, and every read that it waits for. */
    const typed = async (email: string) => {
      fixture.cookies.clear();
      fixture.responseHeaders.delete("set-cookie");
      fixture.sql.length = 0;
      logs.length = 0;
      const answer = await ownForm(email, false, "/lessons/intro?a=1");
      const seen = {
        answer,
        cookies: outwardCookies(fixture.responseHeaders.getSetCookie()),
        headers: [...fixture.responseHeaders].filter(([name]) => name !== "set-cookie"),
        reads: fixture.sql.map((one) => [one.sql, one.reader, one.deferredPool]),
        logs: [...logs],
      };
      expect(asked).toEqual([]);
      await flushAfter();
      return seen;
    };
    const member = await typed(MEMBER);
    expect(asked).toEqual([]);
    const stranger = await typed(UNKNOWN);
    expect(asked.splice(0)).toEqual([["old", UNKNOWN, "/lessons/intro?a=1"]]);
    const block = await suppressionHmac(MEMBER, KEY);
    fixture.suppressed.add(block);
    const blocked = await typed(MEMBER);
    expect(asked.splice(0)).toEqual([["blocked", MEMBER, "/lessons/intro?a=1"]]);
    vi.stubEnv("EGGHEAD_BLOCKED_PEOPLE_BACK", undefined);
    const off = await typed(MEMBER);
    expect(asked).toEqual([]);
    const { reads, ...outward } = blocked;
    for (const other of [member, stranger, off]) {
      const { reads: _, ...same } = other;
      expect(outward).toEqual(same);
    }
    // What the setting adds waits until the answer is out.
    expect(reads).toEqual(off.reads);
    // Neither the public route nor another deployment offers it.
    vi.stubEnv("EGGHEAD_BLOCKED_PEOPLE_BACK", "1");
    await signIn(MEMBER);
    await flushAfter();
    vi.stubEnv("NEXT_PUBLIC_APP_URL", BASE);
    await typed(MEMBER);
    expect(asked).toEqual([]);
  });

  it.each<[string, SignupRoute]>([
    ["never had an account", { kind: "cb_new" }],
    ["has one here by now", { kind: "existing_cb_account" }],
    ["is blocked", { kind: "rails", reason: "suppressed" }],
    ["still has a plan there", { kind: "rails", reason: "live_rails_subscription" }],
    ["is an address we moved somebody away from", { kind: "rails", reason: "former_address" }],
    [
      "has an old account that is somebody else's",
      { kind: "rails", reason: "rails_id_already_linked" },
    ],
    ["names two people", { kind: "rails", reason: "ambiguous_index" }],
    ["can't be looked up", { kind: "rails", reason: "index_unavailable" }],
  ])("nothing goes to an address that %s, and nothing is counted", async (_, route) => {
    const old = oldAccounts();
    old.route = async () => route;
    await ask();
    expect(old.reads).toEqual([OLD]);
    expect(logs).toEqual([notSent("no_account")]);
    expect([sent, marks(), linkRows()]).toEqual([[], [], []]);
  });

  it("nothing goes while a payment for the address is still being finished", async () => {
    const old = oldAccounts();
    old.payment = async () => [{ state: "parked", sessionId: "cs_synthetic" }];
    await ask();
    expect(old.reads).toEqual([OLD, "payment"]);
    expect(logs).toEqual([notSent("no_account")]);
    expect([sent, marks(), linkRows()]).toEqual([[], [], []]);
  });

  it("a blocked address gets none, also when it was blocked after the answer", async () => {
    oldAccounts();
    fixture.suppressed.add(await suppressionHmac(OLD, KEY));
    await ask();
    expect(logs).toEqual([notSent("blocked")]);
    fixture.suppressed.clear();
    logs.length = 0;
    await ownForm(OLD, false);
    fixture.suppressed.add(await suppressionHmac(OLD, KEY));
    await flushAfter();
    expect(logs).toEqual([notSent("no_account"), ["erasure_suppression: delivery refused"]]);
    expect([sent, marks()]).toEqual([[], []]);
  });

  it("nothing goes when the route, the payment, the markers or the link can't be read or saved", async () => {
    const old = oldAccounts();
    const broken = async () => {
      throw new Error(`${OLD} ${LINK_MATERIAL}`);
    };
    const { route, payment } = old;
    const quiet = async (...between: unknown[][]) => {
      await ask();
      expect(logs).toEqual([notSent("no_account"), ...between, came("failed")]);
      expect([sent, marks(), linkRows()]).toEqual([[], [], []]);
      assertPrivateLogs();
      expect(inspect(logs)).not.toContain(OLD);
      logs.length = 0;
    };
    old.route = broken;
    await quiet();
    old.route = route;
    old.payment = broken;
    await quiet([
      '[egghead-subscriptions] warning=earlier-payment-unreadable {"source":"database","name":"Error","type":null,"code":null}',
    ]);
    old.payment = payment;
    fixture.failMarks = true;
    await quiet();
    fixture.failMarks = false;
    fixture.failTokenInsert = true;
    await quiet();
    fixture.failTokenInsert = false;
    // The address's own marker is saved, the site's isn't.
    const set = fixture.marks.set.bind(fixture.marks);
    const saved = vi.spyOn(fixture.marks, "set").mockImplementation((key, mark) => {
      if (mark.identifier.startsWith("old-account-site:")) throw new Error("no room");
      return set(key, mark);
    });
    await quiet();
    expect(saved).toHaveBeenCalledTimes(2);
    saved.mockRestore();
    await ask();
    expect(sent).toHaveLength(1);
  });

  it("an email that certainly didn't go isn't counted, and one that may have gone is", async () => {
    oldAccounts();
    // Postmark holds an address that bounced. Anybody can type one, so nobody lifts that.
    hold = { asked: [], held: true, lift: "Deleted" };
    await ask();
    expect(hold.asked).toEqual(["send"]);
    expect(logs).toEqual([notSent("no_account"), came("failed")]);
    expect([sent, marks()]).toEqual([[], []]);
    hold = undefined;
    logs.length = 0;
    providerFails = true;
    await ask();
    expect(logs).toEqual([notSent("no_account"), came("failed")]);
    expect(marks()).toHaveLength(2);
    assertPrivateLogs();
  });

  it("three a day for an address, whatever its +tag, and each goes to the address as typed", async () => {
    const old = oldAccounts();
    old.route = async () => ({ kind: "cb_link", railsUserId: parseRailsUserId(4242) });
    const [name, host] = OLD.split("@");
    await ask(`${name}+one@${host}`);
    await ask(`${name}+two+three@${host}`);
    await ask(OLD);
    await ask(OLD);
    await ask(`${name}+four@${host}`);
    expect(logs.filter((line) => String(line[0]).includes("old_account"))).toEqual(
      ["sent", "sent", "sent", "limit", "limit"].map(came),
    );
    const own = await suppressionHmac(OLD, KEY);
    expect(marks().filter((mark) => mark === `old-account-send:${own}`)).toHaveLength(3);
    const [first] = fixture.marks.values();
    const left = (first?.expires.getTime() ?? 0) - Date.now();
    expect(left).toBeGreaterThan(23.9 * 60 * 60 * 1000);
    expect(left).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 1000);
    // Somebody else's address is counted for itself.
    await ask(`other-${OLD}`);
    expect(logs.at(-1)).toEqual(came("sent"));
    // A second email doesn't end the first link.
    expect(sent).toHaveLength(4);
  });

  it("has a place of its own, and starts only while no member's link is being sent", async () => {
    const old = oldAccounts();
    const queue = await import("../../src/coursebuilder/login-only-deferred-queue");
    let release = fixture.onTokenInsert;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = queue.runBoundedLoginOnlyDeferredWork(() => gate);
    await ask();
    expect(logs).toEqual([notSent("no_account"), came("busy")]);
    expect([sent, marks(), old.reads]).toEqual([[], [], []]);
    release();
    await work;
    // One is slow: a second one isn't started, and two members' links go meanwhile.
    logs.length = 0;
    let finish = fixture.onTokenInsert;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    old.payment = async () => {
      await slow;
      return [];
    };
    await ownForm(OLD, false);
    const first = flushAfter();
    await vi.waitFor(() => expect(old.reads).toEqual([OLD, "payment"]));
    await ask();
    expect(logs.at(-1)).toEqual(came("busy"));
    expect(old.reads).toHaveLength(2);
    let done = fixture.onTokenInsert;
    const both = new Promise<void>((resolve) => {
      done = resolve;
    });
    const members = [1, 2].map(() => queue.runBoundedLoginOnlyDeferredWork(() => both));
    expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 0, dropped: 0 });
    done();
    await Promise.all(members);
    await ownForm(MEMBER);
    expect(sent).toHaveLength(1);
    // It has a connection of its own too, only while this is on.
    expect(fixture.pools.map((pool) => pool.connectionLimit)).toContain(3);
    finish();
    await first;
    expect(sent).toHaveLength(2);
    // Its place is free again, but not for work that's too late.
    expect(await queue.runSpareLoginOnlyDeferredWork(async () => {}, performance.now())).toBe(
      false,
    );
    expect(await queue.runSpareLoginOnlyDeferredWork(async () => {}, Infinity)).toBe(true);
    expect(queue.getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 0 });
  });

  it("the button refuses what we didn't seal, or what is over, and reads nothing about the address", async () => {
    const old = oldAccounts();
    await ask();
    old.reads.length = 0;
    const form = button();
    const sealed = form.get("a") ?? "";
    const { encode } = await import("next-auth/jwt");
    const made = (over: { secret?: string; salt?: string; maxAge?: number }) =>
      encode({
        token: { email: OLD },
        secret: "synthetic-login-canary-secret",
        salt: "egghead-old-account-link",
        maxAge: 60,
        ...over,
      });
    fixture.sql.length = 0;
    const forged = [
      "",
      OLD,
      `${sealed}x`,
      sealed.slice(0, -1),
      await made({ secret: "somebody-else" }),
      await made({ salt: "authjs.session-token" }),
      await made({ maxAge: -60 }),
    ];
    await mapInOrder(forged, async (a) => {
      expect(await press(new URLSearchParams({ a, next: "/" }))).toBe(FAILED);
    });
    expect(fixture.sql).toEqual([]);
    // Sealed by us, but no link we sent: the row is asked for, and nothing else.
    expect(await press(new URLSearchParams({ a: await made({}), next: "/" }))).toBe(FAILED);
    expect(fixture.sql.map((one) => one.sql.split(" ")[0])).toEqual(["select"]);
    // The row is over.
    const row = fixture.tokens.get(linkRows()[0] ?? "");
    if (!row) throw new Error("Missing link");
    const { expires } = row;
    row["expires"] = "2020-01-01 00:00:00.000";
    expect(await press(form)).toBe(FAILED);
    expect([old.reads, fixture.users.size, fixture.sessions.size]).toEqual([[], 1, 0]);
    row["expires"] = expires;
    expect(await press(form)).toBe(`${BASE}/lessons/intro?a=1`);
    // Another site's form isn't even read.
    expect((await clickSignInLink({ form, origin: "https://evil.example.test" })).status).toBe(403);
    expect(inspect(logs)).not.toContain(OLD);
  });

  it("asks again at the button, and whatever is refused or fails there leaves the link good", async () => {
    const old = oldAccounts();
    await ask();
    const form = button();
    const { route, payment, account } = old;
    const refused = async (lines: unknown[][] = []) => {
      logs.length = 0;
      expect(await press(form)).toBe(FAILED);
      expect(logs).toEqual(lines);
      expect([linkRows().length, fixture.users.size, fixture.sessions.size]).toEqual([1, 1, 0]);
      Object.assign(old, { route, payment, account });
    };
    const alarm = ["[signup] Sign-in link failed alert=signin-link-failed"];
    old.route = async () => ({ kind: "rails", reason: "suppressed" });
    await refused();
    old.route = async () => ({ kind: "cb_new" });
    await refused();
    old.route = async () => {
      throw new Error(OLD);
    };
    await refused([alarm]);
    old.payment = async () => [{ state: "parked", sessionId: "cs_synthetic" }];
    await refused();
    old.account = async () => null;
    await refused();
    old.account = async () => {
      throw new Error(OLD);
    };
    await refused([alarm]);
    expect(await press(form)).toBe(`${BASE}/lessons/intro?a=1`);
  });

  it.each([1213, 1062])("tries again after another press wrote first (%i)", async (errno) => {
    const old = oldAccounts();
    await ask();
    const { account } = old;
    const lost = Object.assign(new Error(OLD), { errno });
    old.account = async () => {
      old.account = account;
      throw lost;
    };
    logs.length = 0;
    old.reads.length = 0;
    expect(await press()).toBe(`${BASE}/lessons/intro?a=1`);
    // Who is at the address is asked again, too.
    expect(old.reads).toEqual([OLD, "payment", OLD, "payment"]);
    expect(logs).toEqual([came("came_back")]);
  });

  it("an account made since the email is signed in, and none is counted as come back", async () => {
    const old = oldAccounts();
    await ask();
    fixture.users.set("made-since", {
      ...fixture.users.get("existing"),
      id: "made-since",
      email: OLD,
    });
    old.route = async () => ({ kind: "existing_cb_account" });
    old.account = async () => "made-since";
    logs.length = 0;
    expect(await press()).toBe(`${BASE}/lessons/intro?a=1`);
    expect(logs).toEqual([]);
    expect(await (await request("session")).json()).toMatchObject({ user: { id: "made-since" } });
  });

  it("an account another press makes just before ours is signed in, and ours isn't counted", async () => {
    const old = oldAccounts();
    await ask();
    // We asked who is here, and only then the other one was saved.
    old.account = async () => {
      fixture.users.set("made-first", {
        ...fixture.users.get("existing"),
        id: "made-first",
        email: OLD,
      });
      return "made-first";
    };
    logs.length = 0;
    expect(await press()).toBe(`${BASE}/lessons/intro?a=1`);
    expect(logs).toEqual([]);
  });

  it("an account our first try saved is counted, though only the second one hears of it", async () => {
    const old = oldAccounts();
    await ask();
    let ids = 0;
    old.newUserId = () => `came-back-${++ids}`;
    const save = old.account;
    old.account = async (newUserId) => {
      const saved = await save(newUserId);
      old.account = async () => saved;
      throw Object.assign(new Error("Deadlock found"), { errno: 1213 });
    };
    logs.length = 0;
    expect(await press()).toBe(`${BASE}/lessons/intro?a=1`);
    expect(logs).toEqual([came("came_back")]);
  });

  it("when the sign-in fails after the account was made, the account stays and signs in the ordinary way", async () => {
    oldAccounts();
    await ask();
    fixture.failBindingInsert = true;
    logs.length = 0;
    expect(await press()).toBe(FAILED);
    // The account is there, so it counts.
    expect(logs).toContainEqual(came("came_back"));
    fixture.failBindingInsert = false;
    expect(fixture.users.has("came-back")).toBe(true);
    await ownForm(OLD);
    expect((await request(capturedLink())).headers.get("location")).toBe(`${BASE}/profile`);
  });

  it("a return address that isn't ours becomes the home page", async () => {
    oldAccounts();
    await ask(OLD, "//elsewhere.example.test/odd");
    expect(button().get("next")).toBe("/");
    expect(await press()).toBe(`${BASE}/`);
  });
});
it("apex without the pilot flag retains scoped login, suppression and paid links through a pause", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", undefined);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  expect(Object.keys(await (await request("providers")).json())).toEqual(["github", "postmark"]);
  await expect(
    authConfig.adapter?.createUser?.({
      id: "must-not-be-created",
      email: UNKNOWN,
      emailVerified: null,
    }),
  ).rejects.toThrow();
  await signIn(UNKNOWN);
  expect(sent).toHaveLength(0);
  await signIn(MEMBER);
  expect(sent).toHaveLength(1);
  await request(capturedLink());
  expect(fixture.sessions.size).toBe(1);
  fixture.cookies.clear();
  fixture.sessions.clear();
  await seedSignInLink();
  const click = await clickSignInLink();
  expect(click.headers.get("location")).toBe(`${BASE}${RESUME}`);
  expect(fixture.sessions.size).toBe(1);
  fixture.suppressed.add(await suppressionHmac(MEMBER, KEY));
  expect(await (await request("session")).json()).toBeNull();
  await signIn(MEMBER);
  expect(sent).toHaveLength(1);
  expect(fixture.users.size).toBe(1);
  assertPrivateLogs();
});

// Invitee sign-in (team seats slice 4). Auth.js, link storage, the burn, the
// mint and the email callback are real; the seat claim and the invite's team
// facts are injected, since they live in the membership database.
const TEAM = "subscription-team-canary";
const INVITEE = "invitee";
async function inviteToken(email?: string, subscriptionId = TEAM) {
  const { createTeamInviteToken } = await import("../../src/subscriptions/team-invite-token");
  return createTeamInviteToken(subscriptionId, null, email);
}
function openInvites() {
  vi.stubEnv("EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED", "1");
  fixture.teamWrites = true;
}
type Claim = (invite: {
  subscriptionId: string;
  email: string;
  key: string | null;
}) => Promise<
  | { status: "assigned" | "already-assigned"; userId: string }
  | { status: "full" | "paused" | "not-found" | "refused" }
>;
/** Join-link rows only; the per-address send marker is a separate row. */
const joinRows = () =>
  [...fixture.tokens].filter(([key]) => key.startsWith("team-invite-link:")).map(([, row]) => row);
const sendMarks = () =>
  [...fixture.tokens.keys()].filter((key) => key.startsWith("team-invite-send:"));
/** The click's claim: creates the invitee's account as the real claim would. */
function creatingClaim(status: "assigned" | "already-assigned" = "assigned") {
  return vi.fn<Claim>(async (invite) => {
    fixture.users.set(INVITEE, {
      id: INVITEE,
      name: null,
      role: "user",
      email: invite.email,
      fields: "{}",
      emailVerified: null,
      image: null,
      createdAt: "2026-12-01 00:00:00",
    });
    return { status, userId: INVITEE };
  });
}
async function seedInviteLink(email = UNKNOWN, secret = LINK_SECRET_43) {
  const { teamInviteLinkIdentifier } = await import("../../src/subscriptions/team-invite-link");
  const identifier = teamInviteLinkIdentifier(secret, { subscriptionId: TEAM, email, key: null });
  fixture.tokens.set(identifier, {
    identifier,
    token: TEAM,
    expires: "2099-01-01 00:00:00.000",
    createdAt: new Date(),
  });
  return identifier;
}
const LINK_SECRET_43 = "A".repeat(43);
async function clickJoin(
  form: { t?: string; invite?: string | string[] },
  claim: Claim,
  origin: string | null = BASE,
  requestBase = BASE,
  path = "/team/invite/join",
): Promise<Response> {
  const { NextRequest } = await import("next/server");
  const { handleTeamInviteJoinPost } = await import("../../src/subscriptions/team-invite-join");
  const { ConsumedTeamInviteLink, mintLoginOnlyTokenForClaimedInvite } =
    await import("../../src/server/login-only-token");
  const { GET } = await import("../../src/server/auth");
  const body = new URLSearchParams();
  if (form.t !== undefined) body.append("t", form.t);
  for (const invite of [form.invite ?? []].flat()) body.append("invite", invite);
  const cookie = [...fixture.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  const response = await handleTeamInviteJoinPost(
    new NextRequest(`${requestBase}${path}`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        ...(origin ? { origin } : {}),
      },
      body,
    }),
    async () => ({
      consume: (secret, invite, now) => ConsumedTeamInviteLink.consume(secret, invite, now),
      claim,
      mint: mintLoginOnlyTokenForClaimedInvite,
      authGet: GET,
    }),
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  for (const header of response.headers.getSetCookie()) {
    const first = header.split(";")[0];
    const index = first?.indexOf("=") ?? -1;
    if (first && index > 0) fixture.cookies.set(first.slice(0, index), first.slice(index + 1));
  }
  // The browser posts the same form again, to the address in the answer.
  const again = response.status === 307 ? response.headers.get("location") : null;
  if (again && path.includes("again=")) throw new Error("Sent back twice");
  return again ? clickJoin(form, claim, origin, requestBase, again) : response;
}
/** One join request as the browser sends it, and what it answers; nothing follows. */
async function joinOnce(form: Record<string, string>, origin = BASE) {
  const { NextRequest } = await import("next/server");
  const { POST } = await import("../../src/app/team/invite/join/route");
  return POST(
    new NextRequest(`${BASE}/team/invite/join`, {
      method: "POST",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    }),
  );
}
type InviteFacts = {
  state?: "open" | "full" | "paused" | "closed" | null;
  /** The team's invite key now. */
  key?: string;
  route?:
    | { kind: "cb_new" }
    | { kind: "existing_cb_account" }
    | { kind: "rails"; reason: import("../../src/signup/signup-route").RailsRouteReason };
  seated?: boolean;
};
/** Ask for a link the way the invite page does, with real link storage. */
async function requestInvite(token: string, email: string, facts: InviteFacts = {}, origin = BASE) {
  const { deferTeamInviteSignIn } = await import("../../src/subscriptions/team-invite-signin");
  const { issueTeamInviteLink, reserveTeamInviteSend } =
    await import("../../src/subscriptions/team-invite-link");
  const { issueSignInLink, existingUserId } = await import("../../src/signup/signin-link");
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  const { verifyTeamInviteToken } = await import("../../src/subscriptions/team-invite-token");
  const auth = () => getAuthMysqlPool("deferred-token");
  const mail: { kind: string; url: string; to: string }[] = [];
  const notes: { kind: string; to: string }[] = [];
  const statesAskedFor: string[] = [];
  // Bound the way the invite page binds it: from the signed payload, so a
  // token for another team plans for that team (Astra r2 N1).
  const payload = verifyTeamInviteToken(token);
  if (!payload) throw new Error("fixture invite token did not verify");
  const invite = { subscriptionId: payload.subscriptionId, email, key: payload.key };
  const outcome = await deferTeamInviteSignIn(
    { inviteToken: token, invite, origin },
    () => ({
      team: async (subscriptionId) => {
        statesAskedFor.push(subscriptionId);
        return facts.state === null
          ? null
          : { inviteState: facts.state ?? "open", inviteKey: facts.key ?? null };
      },
      route: async () => facts.route ?? { kind: "cb_new" },
      existingUserId: (normalized) => existingUserId(auth(), normalized),
      holdsSeat: async () => facts.seated ?? false,
      issueSignInLink: (input) => issueSignInLink(auth(), input),
      issueInviteLink: (input) => issueTeamInviteLink(auth(), input),
      reserveSend: (address, now) => reserveTeamInviteSend(auth(), address, now),
      liftHold: async () => async () => {},
      now: () => new Date(),
    }),
    async (plan, to) => {
      if (!("url" in plan)) {
        notes.push({ kind: plan.kind, to });
        return;
      }
      mail.push({ kind: plan.kind, url: plan.url, to });
      sent.push(plan.url);
    },
  );
  await flushAfter();
  return { outcome, mail, notes, invite, statesAskedFor };
}

it("team invite: a first-time invitee asks, clicks once and is signed in on the team", async () => {
  openInvites();
  const token = await inviteToken(UNKNOWN);
  const { outcome, mail } = await requestInvite(token, UNKNOWN);
  expect(outcome).toBe("accepted");
  expect(mail).toHaveLength(1);
  const [letter] = mail;
  if (!letter) throw new Error("No invite mail");
  expect(letter.kind).toBe("team_invite_join");
  expect(letter.to).toBe(UNKNOWN);
  const link = new URL(letter.url);
  expect(link.origin).toBe(BASE);
  expect(link.pathname).toBe(`/team/invite/${encodeURIComponent(token)}/join`);
  expect(link.search).toBe("");
  // The stored row names neither the address nor the secret.
  const [row] = joinRows();
  expect(joinRows()).toHaveLength(1);
  // The send marker is keyed by an HMAC: it names no address either.
  expect(sendMarks()).toHaveLength(1);
  expect(sendMarks().join()).not.toContain(UNKNOWN);
  expect(JSON.stringify(row)).not.toContain(UNKNOWN);
  expect(JSON.stringify(row)).not.toContain(linkCodeIn(link.hash) ?? LINK_MATERIAL);
  const claim = creatingClaim();
  const click = await clickJoin({ t: linkCodeIn(link.hash) ?? "", invite: token }, claim);
  expect(click.status).toBe(302);
  expect(click.headers.get("location")).toBe(`${BASE}/profile?team=joined`);
  expect(claim.mock.calls).toEqual([[{ subscriptionId: TEAM, email: UNKNOWN, key: null }]]);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: INVITEE, email: UNKNOWN },
  });
  expect(joinRows()).toHaveLength(0);
  expect(fixture.sessions.size).toBe(1);
  fixture.cookies.clear();
  const replay = await clickJoin({ t: linkCodeIn(link.hash) ?? "", invite: token }, claim);
  expect(replay.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).toHaveBeenCalledOnce();
  expect(fixture.sessions.size).toBe(1);
  assertPrivateLogs();
});

it("team invite: the join button's first request, sent up to three times, spends nothing", async () => {
  openInvites();
  const token = await inviteToken(UNKNOWN);
  const { mail } = await requestInvite(token, UNKNOWN);
  const t = linkCodeIn(new URL(mail[0]?.url ?? "").hash) ?? "";
  const { admitLoginOnlyRequest } =
    await import("../../src/coursebuilder/login-only-response-floor");
  const rows = [...fixture.tokens.keys()];
  fixture.sql.length = 0;
  // Every place for a sign-in is taken, and it answers all the same.
  const places = Array.from({ length: 50 }, () => admitLoginOnlyRequest());
  expect(admitLoginOnlyRequest()).toBeNull();
  const invented = { t: LINK_SECRET_43, invite: "invented" };
  const answers = await Promise.all(
    [{ t, invite: token }, invented].flatMap((form) => [1, 2, 3].map(() => joinOnce(form))),
  );
  for (const answer of answers) {
    expect(answer.status).toBe(307);
    expect(answer.headers.get("location")).toBe("/team/invite/join?again=1");
    // The page's policy stays. With `no-referrer` the browser would send no origin next.
    expect(answer.headers.get("referrer-policy")).toBeNull();
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.getSetCookie()).toEqual([]);
  }
  expect(fixture.sql).toEqual([]);
  expect([...fixture.tokens.keys()]).toEqual(rows);
  expect(joinRows()).toHaveLength(1);
  await Promise.all(places.map((finish) => finish?.() ?? Promise.resolve()));
  // Another site's form isn't even sent back.
  expect((await joinOnce({ t, invite: token }, "https://evil.example.test")).status).toBe(403);
  const claim = creatingClaim();
  const marked = "/team/invite/join?again=1";
  // Another site can't get in by setting the marker itself.
  const forged = await clickJoin(
    { t, invite: token },
    claim,
    "https://evil.example.test",
    BASE,
    marked,
  );
  expect(forged.status).toBe(403);
  expect(claim).not.toHaveBeenCalled();
  // With the marker already there the button works at once, and once.
  const joined = await clickJoin({ t, invite: token }, claim, BASE, BASE, marked);
  expect(joined.headers.get("location")).toBe(`${BASE}/profile?team=joined`);
  expect(joinRows()).toHaveLength(0);
  const replay = await clickJoin({ t, invite: token }, claim);
  expect(replay.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).toHaveBeenCalledOnce();
  assertPrivateLogs();
});

// Opus r3 nit 1: the emailed link and the join POST's Origin check take
// their origin from one place, signInLinkOrigin, whatever the request's own
// host. Here AUTH_URL and the site URL differ.
const SITE = "https://www.site.example.test";
async function inviteOrigin() {
  const { signInLinkOrigin } = await import("../../src/signup/signin-origin");
  const { getSiteUrl } = await import("../../src/coursebuilder/stripe-provider");
  return signInLinkOrigin(getSiteUrl);
}
it.each([
  {
    what: "a new invitee gets the link",
    route: { kind: "cb_new" },
    lift: "Deleted",
    asked: ["send", "lift", "send"],
  },
  {
    what: "a new invitee after a complaint gets none",
    route: { kind: "cb_new" },
    lift: "Failed",
    asked: ["send", "lift"],
  },
  {
    what: "somebody with an account gets the link",
    route: { kind: "existing_cb_account" },
    lift: "Deleted",
    asked: ["send", "lift", "send"],
  },
  {
    what: "a note doesn't lift it",
    route: { kind: "rails", reason: "former_address" },
    lift: "Deleted",
    asked: ["send"],
  },
] as const)(
  "team invite, while Postmark holds the address: $what",
  async ({ route, lift, asked }) => {
    openInvites();
    const { deferTeamInviteSignIn } = await import("../../src/subscriptions/team-invite-signin");
    hold = { asked: [], held: true, lift };
    const outcome = await deferTeamInviteSignIn(
      {
        inviteToken: await inviteToken(MEMBER),
        invite: { subscriptionId: TEAM, email: MEMBER, key: null },
        origin: BASE,
      },
      () => ({
        team: async () => ({ inviteState: "open", inviteKey: null }),
        route: async () => route,
        existingUserId: async () => (route.kind === "existing_cb_account" ? "existing" : null),
        holdsSeat: async () => false,
        issueSignInLink: async () => LINK_SECRET,
        issueInviteLink: async () => LINK_SECRET,
        reserveSend: async () => true,
        liftHold: async () => async () => {},
        now: () => new Date(),
      }),
    );
    await flushAfterLift();
    expect(outcome).toBe("accepted");
    expect(hold.asked).toEqual(asked);
    const lines = logs
      .map((args) => String(args[0]))
      .filter((line) => !line.includes("invite-held"));
    expect(lines).toEqual(
      asked.length === 3
        ? [wentAfterLift(0)]
        : [
            `[email] An email somebody asked for failed cause=${route.kind === "rails" ? "refused" : "held"}`,
            "[team] Invitee sign-in email failed alert=team-invite-email-failed",
          ],
    );
    expect(inspect(logs)).not.toContain(MEMBER);
  },
);
it("team invite: with AUTH_URL set, the link and the join check both use it, not the site URL", async () => {
  openInvites();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", SITE);
  const token = await inviteToken(UNKNOWN);
  const { mail } = await requestInvite(token, UNKNOWN, {}, await inviteOrigin());
  const link = new URL(mail[0]?.url ?? "");
  expect(link.origin).toBe(BASE);
  const secret = linkCodeIn(link.hash) ?? "";
  const claim = creatingClaim();
  // The site URL's origin is not the configured one: refused before anything.
  const wrong = await clickJoin({ t: secret, invite: token }, claim, SITE);
  expect(wrong.status).toBe(403);
  expect(claim).not.toHaveBeenCalled();
  expect(joinRows()).toHaveLength(1);
  // The link's own origin, posted from a page on that origin, joins.
  const click = await clickJoin({ t: secret, invite: token }, claim, link.origin);
  expect(click.headers.get("location")).toBe(`${BASE}/profile?team=joined`);
  expect(claim).toHaveBeenCalledOnce();
});
it("team invite: with no Auth.js URL, the link and the join check both use the site URL", async () => {
  openInvites();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", SITE);
  vi.stubEnv("AUTH_URL", undefined);
  vi.stubEnv("NEXTAUTH_URL", undefined);
  const token = await inviteToken(UNKNOWN);
  const { mail } = await requestInvite(token, UNKNOWN, {}, await inviteOrigin());
  const link = new URL(mail[0]?.url ?? "");
  expect(link.origin).toBe(SITE);
  const claim = creatingClaim();
  // The request arrives on another host (an internal or proxied URL). The
  // check still wants the link's origin: the request's host is refused, and
  // the link's origin passes the check (here to the verification failure of
  // a wrong secret, redirected on the site origin).
  const internal = await clickJoin({ t: LINK_SECRET_43, invite: token }, claim, BASE, BASE);
  expect(internal.status).toBe(403);
  const fromLink = await clickJoin({ t: LINK_SECRET_43, invite: token }, claim, SITE, BASE);
  expect(fromLink.headers.get("location")).toBe(`${SITE}/login?error=Verification`);
  expect(claim).not.toHaveBeenCalled();
});

it("team invite: an existing account gets an ordinary sign-in link back to its invite", async () => {
  openInvites();
  const token = await inviteToken(MEMBER);
  const { mail } = await requestInvite(token, MEMBER, { route: { kind: "existing_cb_account" } });
  expect(mail.map((letter) => letter.kind)).toEqual(["team_invite_sign_in"]);
  const link = new URL(mail[0]?.url ?? "");
  expect(link.pathname).toBe("/signin/link");
  expect(link.searchParams.get("next")).toBe(`/team/invite/${encodeURIComponent(token)}`);
  expect(link.href).not.toContain(encodeURIComponent(MEMBER));
  assertPrivateLogs();
});

// Every request is accepted the same way; only an open seat for an address
// that has not taken it yet gets mail. A tombstone looks exactly like a send.
it.each([
  ["a tombstoned address", { route: { kind: "rails", reason: "suppressed" } }, UNKNOWN],
  ["a team with no open seat", { state: "full" }, UNKNOWN],
  ["an invitation from before the team's new key", { key: "a-new-key" }, UNKNOWN],
  ["a team that is gone", { state: null }, UNKNOWN],
  ["an invite already accepted", { route: { kind: "existing_cb_account" }, seated: true }, MEMBER],
  // The route is decided before anyone looks for an account, so a member can get these.
  [
    "a seated member while the old site can't be read",
    { route: { kind: "rails", reason: "index_unavailable" }, seated: true },
    MEMBER,
  ],
  [
    "a seated member who also pays on the old site",
    { route: { kind: "rails", reason: "live_rails_subscription" }, seated: true },
    MEMBER,
  ],
  [
    "an account the route saw but storage lacks",
    { route: { kind: "existing_cb_account" } },
    UNKNOWN,
  ],
] as const)("team invite: %s is accepted and sends nothing", async (_, facts, email) => {
  openInvites();
  const { outcome, mail, notes } = await requestInvite(await inviteToken(email), email, facts);
  expect(outcome).toBe("accepted");
  expect(mail).toEqual([]);
  expect(notes).toEqual([]);
  expect(fixture.tokens.size).toBe(0);
  // Decided, not failed: no alert fires for an ordinary no-send.
  expect(inspect(logs)).not.toContain("alert=team-invite");
  assertPrivateLogs();
});

it.each([
  ["live_rails_subscription", "team_invite_help"],
  ["rails_id_already_linked", "team_invite_help"],
  ["ambiguous_index", "team_invite_help"],
  ["former_address", "team_invite_help"],
  ["index_unavailable", "team_invite_unavailable"],
  ["old_plan_unread", "team_invite_unavailable"],
  ["flag_off", "team_invite_unavailable"],
] as const)(
  "team invite: an invitee held for %s is told once, with no link, and Support gets a fixed line",
  async (reason, kind) => {
    openInvites();
    const facts = { route: { kind: "rails", reason } } as const;
    const first = await requestInvite(await inviteToken(UNKNOWN), UNKNOWN, facts);
    expect(first.outcome).toBe("accepted");
    expect(first.notes).toEqual([{ kind, to: UNKNOWN }]);
    expect(first.mail).toEqual([]);
    // Nothing that opens anything: only the send window was stored.
    expect(sendMarks()).toHaveLength(1);
    expect(fixture.tokens.size).toBe(1);
    // Asking again, for any team, can't fill the inbox.
    const again = await requestInvite(
      await inviteToken(UNKNOWN, "subscription-other"),
      UNKNOWN,
      facts,
    );
    expect(again.outcome).toBe("accepted");
    expect([...again.notes, ...again.mail]).toEqual([]);
    expect(inspect(logs)).toContain("alert=team-invite-held");
    // An account without a seat on this team is told the same.
    const member = await requestInvite(await inviteToken(MEMBER), MEMBER, facts);
    expect(member.notes).toEqual([{ kind, to: MEMBER }]);
    expect(member.mail).toEqual([]);
    assertPrivateLogs();
  },
);

it.each([
  ["a copy-link invite with no address", async () => ({ invite: await inviteToken() })],
  ["an invite for another address", async () => ({ invite: await inviteToken(MEMBER) })],
  [
    "an invite for another team",
    async () => ({ invite: await inviteToken(UNKNOWN, "subscription-other") }),
  ],
  ["a Rails invite id", async () => ({ invite: "0e3c0a3e-6d5f-4d55-9d0a-7d3f1c2b9a10" })],
  [
    "two invites",
    async () => ({ invite: [await inviteToken(UNKNOWN), await inviteToken(UNKNOWN)] }),
  ],
  ["a tampered invite", async () => ({ invite: `${await inviteToken(UNKNOWN)}x` })],
  ["no secret", async () => ({ invite: await inviteToken(UNKNOWN), t: "" })],
  ["another secret", async () => ({ invite: await inviteToken(UNKNOWN), t: "B".repeat(43) })],
])("team invite: a click with %s seats nobody and keeps the link", async (_, build) => {
  openInvites();
  const row = await seedInviteLink();
  const claim = creatingClaim();
  const form = await build();
  const click = await clickJoin({ t: LINK_SECRET_43, ...form }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).not.toHaveBeenCalled();
  expect(fixture.tokens.has(row)).toBe(true);
  await noSession();
  assertPrivateLogs();
});

it("team invite: the click refuses a foreign origin, and does nothing while the flag or team writes are off", async () => {
  openInvites();
  const row = await seedInviteLink();
  const claim = creatingClaim();
  const invite = await inviteToken(UNKNOWN);
  expect(
    (await clickJoin({ t: LINK_SECRET_43, invite }, claim, "https://evil.example.test")).status,
  ).toBe(403);
  expect((await clickJoin({ t: LINK_SECRET_43, invite }, claim, null)).status).toBe(403);
  vi.stubEnv("EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED", "0");
  // At once: there is nothing to come back for.
  const off = await joinOnce({ t: LINK_SECRET_43, invite });
  expect([off.status, off.headers.get("location")]).toEqual([303, `${BASE}/login`]);
  expect((await clickJoin({ t: LINK_SECRET_43, invite }, claim)).headers.get("location")).toBe(
    `${BASE}/login`,
  );
  vi.stubEnv("EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED", "1");
  fixture.teamWrites = false;
  expect((await clickJoin({ t: LINK_SECRET_43, invite }, claim)).headers.get("location")).toBe(
    `${BASE}/login`,
  );
  expect(claim).not.toHaveBeenCalled();
  expect(fixture.tokens.has(row)).toBe(true);
  await noSession();
});

it.each([
  ["a full team", { status: "full" }, (path: string) => `${path}?status=claimed`],
  // Paused after the link was mailed: the claim re-reads the state under the lock.
  ["a team paused since the mail", { status: "paused" }, (path: string) => `${path}?status=paused`],
  ["a team that is gone", { status: "not-found" }, (path: string) => `${path}?error=unavailable`],
  ["a refused claim", { status: "refused" }, () => "/login?error=Verification"],
  // The claim seated someone whose address is not the invite's: never sign them in.
  [
    "another account",
    { status: "assigned", userId: "existing" },
    () => "/login?error=Verification",
  ],
] as const)("team invite: %s burns the link and signs nobody in", async (_, result, where) => {
  openInvites();
  const row = await seedInviteLink();
  const invite = await inviteToken(UNKNOWN);
  const claim = vi.fn<Claim>(async () => result);
  const click = await clickJoin({ t: LINK_SECRET_43, invite }, claim);
  expect(click.headers.get("location")).toBe(
    `${BASE}${where(`/team/invite/${encodeURIComponent(invite)}`)}`,
  );
  expect(claim).toHaveBeenCalledOnce();
  expect(fixture.tokens.has(row)).toBe(false);
  await noSession();
  assertPrivateLogs();
});

it("team invite: an already-seated invitee lands on the team as a member", async () => {
  openInvites();
  await seedInviteLink();
  const click = await clickJoin(
    { t: LINK_SECRET_43, invite: await inviteToken(UNKNOWN) },
    creatingClaim("already-assigned"),
  );
  expect(click.headers.get("location")).toBe(`${BASE}/profile?team=already-member`);
  expect(fixture.sessions.size).toBe(1);
});

it("team invite: a failing claim logs one fixed line and signs nobody in", async () => {
  openInvites();
  await seedInviteLink();
  const claim = vi.fn<Claim>(async () => {
    throw new Error(`synthetic claim failure ${UNKNOWN} ${LINK_MATERIAL}`);
  });
  const click = await clickJoin({ t: LINK_SECRET_43, invite: await inviteToken(UNKNOWN) }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(inspect(logs)).toContain("alert=team-invite-join-failed");
  await noSession();
  assertPrivateLogs();
});

it("team invite: a copy-link click is refused even when a row is bound to it", async () => {
  openInvites();
  const { createHash } = await import("node:crypto");
  const { TEAM_INVITE_LINK_NAMESPACE } = await import("../../src/subscriptions/team-invite-link");
  // The identifier a copy link (no address) would hash to; issuing never makes one.
  const row = `${TEAM_INVITE_LINK_NAMESPACE}${createHash("sha256")
    .update(JSON.stringify([LINK_SECRET_43, TEAM, null]))
    .digest("hex")}`;
  fixture.tokens.set(row, {
    identifier: row,
    token: TEAM,
    expires: "2099-01-01 00:00:00.000",
    createdAt: new Date(),
  });
  const claim = creatingClaim();
  const click = await clickJoin({ t: LINK_SECRET_43, invite: await inviteToken() }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).not.toHaveBeenCalled();
  expect(fixture.tokens.has(row)).toBe(true);
  await noSession();
});

it("team invite: a link row naming another team is burned and seats nobody", async () => {
  openInvites();
  const row = await seedInviteLink();
  const stored = fixture.tokens.get(row);
  if (!stored) throw new Error("No seeded link");
  stored["token"] = "subscription-other";
  const claim = creatingClaim();
  const click = await clickJoin({ t: LINK_SECRET_43, invite: await inviteToken(UNKNOWN) }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).not.toHaveBeenCalled();
  expect(fixture.tokens.has(row)).toBe(false);
  await noSession();
});

it("team invite: one email per address per window, across teams, then again after it", async () => {
  openInvites();
  const first = await requestInvite(await inviteToken(UNKNOWN), UNKNOWN);
  expect(first.mail).toHaveLength(1);
  // The same address again, and on another team: accepted the same way, no mail.
  const again = await requestInvite(await inviteToken(UNKNOWN), UNKNOWN);
  const other = await requestInvite(await inviteToken(UNKNOWN, "subscription-other"), UNKNOWN);
  // The second team really is another team: its plan binds subscription-other.
  expect([again.invite.subscriptionId, other.invite.subscriptionId]).toEqual([
    TEAM,
    "subscription-other",
  ]);
  // The planner itself asked about the other team's seats (Opus r3 nit 4).
  expect([again.statesAskedFor, other.statesAskedFor]).toEqual([[TEAM], ["subscription-other"]]);
  expect([again.outcome, other.outcome]).toEqual(["accepted", "accepted"]);
  expect([...again.mail, ...other.mail]).toEqual([]);
  expect(joinRows()).toHaveLength(1);
  // An existing account's sign-in link shares the window.
  const member = await requestInvite(await inviteToken(MEMBER), MEMBER, {
    route: { kind: "existing_cb_account" },
  });
  expect(member.mail).toHaveLength(1);
  expect(
    (
      await requestInvite(await inviteToken(MEMBER), MEMBER, {
        route: { kind: "existing_cb_account" },
      })
    ).mail,
  ).toEqual([]);
  // Once the window has passed, the next request mails again.
  for (const key of sendMarks()) {
    const mark = fixture.tokens.get(key);
    if (mark) mark["expires"] = "2000-01-01 00:00:00.000";
  }
  expect((await requestInvite(await inviteToken(UNKNOWN), UNKNOWN)).mail).toHaveLength(1);
  expect(inspect(logs)).not.toContain("alert=team-invite");
  assertPrivateLogs();
});

it("team invite: a no-send leaves the window open", async () => {
  openInvites();
  await requestInvite(await inviteToken(UNKNOWN), UNKNOWN, { state: "full" });
  expect(sendMarks()).toEqual([]);
  expect((await requestInvite(await inviteToken(UNKNOWN), UNKNOWN)).mail).toHaveLength(1);
});

it("team invite: a click whose sign-in fails keeps the seat, and ordinary sign-in still gets in", async () => {
  openInvites();
  await seedInviteLink();
  const claim = creatingClaim();
  fixture.failBindingInsert = true;
  const click = await clickJoin({ t: LINK_SECRET_43, invite: await inviteToken(UNKNOWN) }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
  expect(claim).toHaveBeenCalledOnce();
  await noSession();
  fixture.failBindingInsert = false;
  // The account the claim made is an ordinary account under the invited address.
  await signIn(UNKNOWN);
  const signedIn = await request(capturedLink());
  expect(signedIn.status).toBeLessThan(400);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: INVITEE, email: UNKNOWN },
  });
});

it("team invite: a browser already signed in as someone else is signed in as the invitee, and only the invitee is seated", async () => {
  openInvites();
  await signIn(MEMBER);
  await request(capturedLink());
  expect(await (await request("session")).json()).toMatchObject({ user: { id: "existing" } });
  await seedInviteLink();
  const claim = creatingClaim();
  const click = await clickJoin({ t: LINK_SECRET_43, invite: await inviteToken(UNKNOWN) }, claim);
  expect(click.headers.get("location")).toBe(`${BASE}/profile?team=joined`);
  expect(claim.mock.calls).toEqual([[{ subscriptionId: TEAM, email: UNKNOWN, key: null }]]);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: INVITEE, email: UNKNOWN },
  });
  assertPrivateLogs();
});
