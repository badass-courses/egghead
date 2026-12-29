import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ResponseCookie } from "next/dist/compiled/@edge-runtime/cookies";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

// Only external platform/transport boundaries are replaced. In particular the
// form action, NextAuth, app adapter, suppression checker and sender are REAL.
const boundary = vi.hoisted(() => ({
  digest: "",
  cookies: new Map<string, { value: string; options: unknown }>(),
  responseHeaders: new Headers(),
  requestHeaders: new Headers({
    host: "production-wiring.example.test",
    "x-forwarded-proto": "https",
  }),
  writes: new Array<string>(),
  tokens: new Map<string, { identifier: string; token: string; expires: Date }>(),
  fetchStripeClients: new WeakSet<object>(),
  /** Make the token lookup fail like a dropped connection (auth-logger-redact). */
  failTokenReads: false,
}));
vi.mock("next/headers", () => ({
  headers: async () => boundary.requestHeaders,
  cookies: async () => {
    const { ResponseCookies } = await import("next/dist/compiled/@edge-runtime/cookies");
    const jar = new ResponseCookies(boundary.responseHeaders);
    return {
      get: (name: string) => boundary.cookies.get(name),
      getAll: () => [...boundary.cookies].map(([name, value]) => ({ name, value: value.value })),
      set: (name: string, value: string, options: Partial<ResponseCookie>) => {
        boundary.cookies.set(name, { value, options });
        jar.set(name, value, options);
      },
    };
  },
}));

// Local redirect proof needs no database server. The same tests use native
// MySQL in CI; no application module or security predicate is mocked.
vi.mock("mysql2/promise", async (importOriginal) => {
  if (process.env["ERASURE_WIRING_MYSQL_URL"]) return importOriginal();
  async function query(input: string | { sql: string }, params: readonly unknown[] = []) {
    const sql = typeof input === "string" ? input : input.sql;
    if (
      boundary.failTokenReads &&
      /egghead_VerificationToken/i.test(sql) &&
      !sql.startsWith("insert")
    )
      throw new Error(`synthetic connection reset during ${sql} with ${JSON.stringify(params)}`);
    if (sql.startsWith("update `egghead_ErasureSuppression`")) return [{ affectedRows: 0 }, []];
    if (sql.includes("AS railsReturnedAt")) return [[], []];
    if (sql.includes("FROM egghead_ErasureSuppression")) return [[{ hmac: boundary.digest }], []];
    if (sql.includes("from `egghead_ErasureSuppression`"))
      return [params.includes(boundary.digest) ? [[boundary.digest]] : [], []];
    if (sql.startsWith("insert into `egghead_VerificationToken`")) {
      boundary.writes.push(sql);
      const [identifier, token, expires] = params;
      if (
        typeof identifier !== "string" ||
        typeof token !== "string" ||
        typeof expires !== "string"
      )
        throw new Error("Unexpected token insert shape");
      boundary.tokens.set(identifier, {
        identifier,
        token,
        expires: new Date(`${expires.replace(" ", "T")}Z`),
      });
      return [{ affectedRows: 1 }, []];
    }
    const row = sql.includes("from `egghead_VerificationToken`")
      ? boundary.tokens.get(String(params[0]))
      : sql.includes("from `egghead_User`")
        ? {
            id: "synthetic-user",
            name: "Synthetic",
            role: "user",
            email: params[0],
            emailVerified: null,
            image: null,
            fields: "{}",
            createdAt: "2026-11-30 00:00:00",
          }
        : null;
    if (row) {
      const projection = sql.slice(7, sql.indexOf(" from "));
      return [
        [
          projection.split(", ").map((column) => {
            const name = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1];
            const value: unknown = name ? Reflect.get(row, name) : null;
            return value instanceof Date
              ? value.toISOString().replace("T", " ").replace("Z", "")
              : value;
          }),
        ],
        [],
      ];
    }
    throw new Error(`Unexpected fixture SQL: ${sql}`);
  }
  const connection = {
    query,
    execute: query,
    beginTransaction: async () => {
      boundary.writes.push("BEGIN");
    },
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
  return {
    default: {
      createPool: () => ({
        ...connection,
        getConnection: async () => connection,
        pool: { on: () => {} },
      }),
    },
  };
});

// Keep the real Stripe SDK and ownership parser, replacing only its HTTP
// transport with fetch so the test's network boundary cannot hit a live API.
vi.mock("stripe", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const NativeStripe = original["default"];
  if (typeof NativeStripe !== "function") throw new Error("Installed Stripe constructor missing");
  const factory: unknown = Reflect.get(NativeStripe, "createFetchHttpClient");
  if (typeof factory !== "function") throw new Error("Installed Stripe fetch transport missing");
  const StripeConstructor = NativeStripe;
  const createHttpClient = factory;
  function fixtureStripe(token: string, options: Record<string, unknown> = {}) {
    const client: unknown = Reflect.construct(StripeConstructor, [
      token,
      { ...options, httpClient: Reflect.apply(createHttpClient, StripeConstructor, []) },
    ]);
    if (!client || typeof client !== "object") throw new Error("Invalid Stripe client");
    boundary.fetchStripeClients.add(client);
    return client;
  }
  return { ...original, default: fixtureStripe, Stripe: fixtureStripe };
});

const mysqlUrl = process.env["ERASURE_WIRING_MYSQL_URL"];
const EMAIL = "erased-wiring@example.test";
const NORMAL = "ordinary-wiring@example.test";
const KEY = "synthetic-wiring-suppression-key";
const SECRET = "synthetic-wiring-auth-secret";
const BASE = "https://production-wiring.example.test";
const fetchEmail = vi.fn<typeof fetch>(async () => Response.json({ MessageID: "synthetic" }));
const stripeReads = new Array<string>();
const network: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href === "https://api.postmarkapp.com/email") return fetchEmail(input, init);
  if (url.href === "https://api.stripe.com/v1/customers/cus_synthetic_wiring") {
    stripeReads.push(url.pathname);
    return Response.json({
      id: "cus_synthetic_wiring",
      object: "customer",
      metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
    });
  }
  throw new Error("Unexpected network request in production wiring proof");
};
async function tokenCount(identifier?: string) {
  if (!mysqlUrl) {
    return identifier === undefined
      ? boundary.writes.length
      : [...boundary.tokens.values()].filter((token) => token.identifier === identifier).length;
  }
  const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
  const [rows] = await getEggheadMysqlPool().query<
    Array<import("mysql2").RowDataPacket & { count: number }>
  >(
    `SELECT COUNT(*) AS count FROM egghead_VerificationToken${identifier === undefined ? "" : " WHERE identifier = ?"}`,
    identifier === undefined ? [] : [identifier],
  );
  return rows[0]?.count ?? 0;
}

beforeAll(async () => {
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  for (const [key, value] of Object.entries({
    EGGHEAD_RUNTIME: "local",
    DATABASE_URL: mysqlUrl ?? "mysql://root:synthetic@127.0.0.1:3307/erasure_wiring_test",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY,
    EGGHEAD_ERASURE_BLOCK_REGISTRATION: "false",
    AUTH_SECRET: SECRET,
    AUTH_URL: BASE,
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.test",
    SEND_EMAILS: "true",
    CREATE_USER_ON_LOGIN: "false",
  }))
    vi.stubEnv(key, value);
  vi.stubEnv("STRIPE_SECRET_TOKEN", undefined);
  boundary.digest = await suppressionHmac(EMAIL, KEY);
  if (mysqlUrl) {
    const { prepareErasureWiringDatabase } = await import("./erasure-production-mysql");
    await prepareErasureWiringDatabase(mysqlUrl, boundary.digest);
  }
}, 120_000);
beforeEach(async () => {
  boundary.cookies.clear();
  boundary.responseHeaders.delete("set-cookie");
  boundary.requestHeaders.delete("cookie");
  boundary.tokens.clear();
  boundary.writes.length = 0;
  fetchEmail.mockClear();
  stripeReads.length = 0;
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", network);
  if (mysqlUrl) {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().query("DELETE FROM egghead_VerificationToken");
  }
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  if (mysqlUrl) {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().end();
  }
  vi.unstubAllEnvs();
});

async function actionResponse(action: () => Promise<unknown>) {
  const { actionAsyncStorage } =
    await import("next/dist/server/app-render/action-async-storage.external");
  const { getRedirectStatusCodeFromError, getURLFromRedirectError } =
    await import("next/dist/client/components/redirect");
  const { isRedirectError } = await import("next/dist/client/components/redirect-error");
  try {
    await actionAsyncStorage.run({ isAction: true }, action);
    throw new Error("Expected the actual Next server-action redirect");
  } catch (error) {
    if (!isRedirectError(error)) throw error;
    return {
      status: getRedirectStatusCodeFromError(error),
      target: getURLFromRedirectError(error),
      headers: [...boundary.responseHeaders.entries()],
      body: {
        name: error.name,
        message: error.message,
        digest: error.digest,
        fields: Object.keys(error).toSorted(),
      },
    };
  }
}

async function formResponse(email: string) {
  const { signInFromOwnForm } = await import("../../src/server/self-service-sign-in");
  const form = new FormData();
  form.set("email", email);
  form.set("redirectTo", "/profile");
  return actionResponse(() => signInFromOwnForm({ email, form }));
}

it("the real form's over-limit result is indistinguishable from an ordinary send", async () => {
  const ordinary = await formResponse(NORMAL);
  expect(fetchEmail).toHaveBeenCalledTimes(1);
  expect(await tokenCount()).toBe(1);
  boundary.cookies.clear();
  boundary.responseHeaders.delete("set-cookie");
  fetchEmail.mockClear();
  const tokenBaseline = await tokenCount();
  const limited = await formResponse(EMAIL);
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(await tokenCount()).toBe(tokenBaseline);
  expect(limited).toEqual(ordinary);
});

it("a normal form request immediately after a limited one still saves its token and sends its email", async () => {
  const limited = await formResponse(EMAIL);
  expect(await tokenCount()).toBe(0);
  expect(fetchEmail).not.toHaveBeenCalled();

  // Do not reset modules, auth config, request context or transport between
  // these requests: the quiet instance must not modify the shared instance.
  const normal = await formResponse(NORMAL);
  expect.soft(await tokenCount(NORMAL)).toBe(1);
  expect.soft(fetchEmail).toHaveBeenCalledTimes(1);
  const body = fetchEmail.mock.calls[0]?.[1]?.body;
  if (typeof body !== "string") throw new Error("Expected the normal Postmark request body");
  const message: unknown = JSON.parse(body);
  expect(message).toMatchObject({ To: NORMAL });
  expect(normal).toEqual(limited);
});

it("the app's production CourseBuilder adapter refuses an unallowed token without a test-supplied guard", async () => {
  const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
  const adapter = getCourseBuilderAdapter();
  await expect(
    adapter.createVerificationToken?.({
      identifier: EMAIL,
      token: "synthetic-token",
      expires: new Date(Date.now() + 900_000),
    }),
  ).rejects.toThrow("erasure_suppression: verification refused");
  expect(await tokenCount()).toBe(0);
});

it("the published CourseBuilder sender uses the app's guarded config and refuses before sending", async () => {
  const { courseBuilderConfig } = await import("../../src/coursebuilder/config");
  const { sendServerEmail } = await import("@coursebuilder/email/send-server-email");
  expect(courseBuilderConfig.authConfig).not.toHaveProperty("adapter");
  expect(courseBuilderConfig.authConfig).not.toHaveProperty("providers");
  // A synthetic provider exercises the actual SDK token path without lending
  // it a production Auth.js requested-link callback or changing registration.
  const configuredProvider = {
    id: "fixture",
    type: "email" as const,
    from: "fixture@example.test",
  };
  const secret = courseBuilderConfig.authConfig.secret;
  if (!secret) throw new Error("Production auth secret missing");
  await expect(
    sendServerEmail({
      email: EMAIL,
      callbackUrl: BASE,
      baseUrl: BASE,
      adapter: courseBuilderConfig.adapter,
      emailProvider: configuredProvider,
      authOptions: { secret },
    }),
  ).rejects.toThrow("Unable to sendVerificationRequest");
  expect(await tokenCount()).toBe(0);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("the installed SDK magic-link action uses the reduced secret-only config and the generic adapter", async () => {
  const { courseBuilderConfig } = await import("../../src/coursebuilder/config");
  const { CourseBuilder } = await import("@coursebuilder/server/http");
  expect(Object.keys(courseBuilderConfig.authConfig)).toEqual(["secret"]);
  vi.stubEnv("SKILL_SECRET", "synthetic-skill-secret");
  const reads: string[] = [];
  const authOptions = new Proxy(courseBuilderConfig.authConfig, {
    get(target, field) {
      if (field !== "secret")
        throw new Error(`SDK read outside minimal auth contract: ${String(field)}`);
      reads.push(field);
      return target.secret;
    },
  });
  const emailProvider = {
    id: "fixture",
    type: "email" as const,
    from: "fixture@example.test",
    options: {},
    generateVerificationToken: async () => "synthetic-sdk-token",
  };
  const request = (email: string) =>
    new Request(`${BASE}/api/coursebuilder/create-magic-link`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-skill-secret": "synthetic-skill-secret" },
      body: JSON.stringify({ email }),
    });
  const options = { ...courseBuilderConfig, providers: [emailProvider], authConfig: authOptions };
  const ordinary = await CourseBuilder(request(NORMAL), options);
  expect(ordinary.status, await ordinary.clone().text()).toBe(200);
  expect(await ordinary.json()).toMatchObject({
    url: expect.stringContaining("/api/auth/callback/fixture?"),
  });
  expect(await tokenCount(NORMAL)).toBe(1);
  expect(reads).toEqual(["secret"]);
  const erased = await CourseBuilder(request(EMAIL), options);
  expect(erased.status).toBe(500);
  expect(await tokenCount(EMAIL)).toBe(0);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("the real public Auth.js route refuses a suppressed address after a valid ordinary-send control", async () => {
  const { NextRequest } = await import("next/server");
  const { GET, POST } = await import("../../src/app/api/auth/[...nextauth]/route");
  const csrfResponse = await GET(new NextRequest(`${BASE}/api/auth/csrf`));
  const body: unknown = await csrfResponse.json();
  const csrfToken: unknown =
    body && typeof body === "object" ? Reflect.get(body, "csrfToken") : null;
  if (typeof csrfToken !== "string") throw new Error("Real Auth.js CSRF setup failed");
  const cookie = csrfResponse.headers
    .getSetCookie()
    .map((value) => value.split(";").at(0))
    .join("; ");
  const request = (email: string) =>
    new NextRequest(`${BASE}/api/auth/signin/postmark`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email, csrfToken, callbackUrl: BASE }),
    });
  const ordinary = await POST(request(NORMAL));
  expect(ordinary.headers.get("location")).toContain("verify-request");
  expect(fetchEmail).toHaveBeenCalledTimes(1);
  const baseline = await tokenCount();
  expect(baseline).toBe(1);
  fetchEmail.mockClear();
  const erased = await POST(request(EMAIL));
  expect(erased.headers.get("location")).not.toContain("verify-request");
  expect(await tokenCount()).toBe(baseline);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("the actual progress import defaults to the production suppression lookup, with no injected predicate", async () => {
  const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
  const { importProgressBatch, emptyProgressImportReceipt, UnmappedContentTally } =
    await import("../../src/progress/import");
  const db = await getEggheadMysqlPool().getConnection();
  const now = new Date();
  const catalog = {
    lessonByRailsId: new Map([[1, "synthetic-lesson"]]),
    lessonBySlug: new Map<string, string>(),
    courseByRailsPlaylistId: new Map<number, string>(),
    courseBySlug: new Map<string, string>(),
    stats: {
      lessonRows: 1,
      lessonRowsWithRailsId: 1,
      duplicateLessonRowsForRailsId: 0,
      courseRows: 0,
      courseRowsWithRailsPlaylistId: 0,
    },
  };
  const receipt = emptyProgressImportReceipt({
    mode: "apply",
    runId: "synthetic-wiring-import",
    source: "synthetic",
    afterRailsUserId: 0,
    catalog,
    startedAt: now,
  });
  try {
    await importProgressBatch({
      db,
      users: [
        {
          railsUserId: 1,
          email: EMAIL,
          lastActiveAt: now,
          lessons: [{ railsLessonId: 1, slug: "synthetic", completedAt: now }],
          series: [],
        },
      ],
      catalog,
      receipt,
      unmapped: new UnmappedContentTally(),
      apply: true,
      now,
    });
    expect(receipt.users.suppressedByErasure).toBe(1);
    expect(receipt.transactions).toBe(0);
    expect(boundary.writes).toHaveLength(0);
  } finally {
    db.release();
  }
});

it("the real Stripe ownership read uses only the offline HTTP boundary", async () => {
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic_wiring");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_synthetic_wiring");
  const { readStripeCustomerMarker } = await import("../../src/subscriptions/ownership-seam");
  await expect(readStripeCustomerMarker("cus_synthetic_wiring")).resolves.toEqual({
    deleted: false,
    metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" },
  });
  expect(stripeReads).toHaveLength(1);
  expect(fetchEmail).not.toHaveBeenCalled();
});

const minutesAgo = (minutes?: number | null) =>
  minutes ? new Date(Date.now() - minutes * 60_000) : null;
/** Who a mail to Postmark is for. */
const recipient = (body: unknown): unknown =>
  typeof body === "string" ? Reflect.get(Object(JSON.parse(body)), "To") : null;

it.skipIf(!mysqlUrl)(
  "the actual invite action reaches its real sender but refuses an erased recipient",
  async () => {
    vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic_wiring");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_synthetic_wiring");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", BASE);
    boundary.requestHeaders.set(
      "cookie",
      "authjs.session-token=synthetic-owner-session; __Secure-authjs.session-token=synthetic-owner-session",
    );
    const { getStripeProvider } = await import("../../src/coursebuilder/stripe-provider");
    const payments = getStripeProvider()?.options.paymentsAdapter;
    if (!payments) throw new Error("Synthetic Stripe transport not configured");
    // Refuse before any action if the real SDK did not get our HTTP transport.
    const client: unknown = Reflect.get(payments, "stripe");
    if (!client || typeof client !== "object") throw new Error("Stripe client missing");
    expect(boundary.fetchStripeClients.has(client)).toBe(true);
    const { inviteTeamMember } = await import("../../src/app/team/actions");
    const invite = (email: string) => {
      const form = new FormData();
      form.set("subscriptionId", "synthetic-subscription");
      form.set("email", email);
      return actionResponse(() => inviteTeamMember(form));
    };
    expect((await invite(NORMAL)).target).toBe("/team?notice=invite-sent");
    expect(stripeReads.length).toBeGreaterThan(0);
    expect(fetchEmail).toHaveBeenCalledTimes(1);
    fetchEmail.mockClear();
    stripeReads.length = 0;
    expect((await invite(EMAIL)).target).toBe("/team?notice=invite-sent");
    expect(stripeReads.length).toBeGreaterThan(0);
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(await tokenCount()).toBe(0);

    // The owner reads the same for everybody. Only a lifted address that has an account
    // here gets its invitation.
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    const people = [
      { who: "unlisted", account: true, listed: false, sent: 1 },
      { who: "stranger", account: false, listed: false, sent: 1 },
      { who: "blocked", account: true, lifted: null, sent: 0 },
      { who: "blocked-stranger", account: false, lifted: null, sent: 0 },
      { who: "lifted", account: true, lifted: 5, sent: 1 },
      { who: "lifted-later", account: true, lifted: 5, erasedAgain: 9, sent: 1 },
      { who: "lifted-stranger", account: false, lifted: 5, sent: 0 },
      { who: "erased-again", account: true, lifted: 5, erasedAgain: 1, sent: 0 },
      {
        who: "never-contact",
        account: true,
        lifted: 5,
        source: "support_do_not_contact",
        sent: 0,
      },
    ];
    const answers = await mapInOrder(people, async (person) => {
      const email = `invite-${person.who}@example.test`;
      if (person.account)
        await getEggheadMysqlPool().query("INSERT INTO egghead_User (id, email) VALUES (?, ?)", [
          `invite-${person.who}`,
          email,
        ]);
      if (person.listed !== false)
        await getEggheadMysqlPool().query(
          "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, reErasedAt) VALUES (?, ?, ?, ?)",
          [
            await suppressionHmac(email, KEY),
            person.source ?? "wiring_fixture",
            minutesAgo(person.lifted),
            minutesAgo(person.erasedAgain),
          ],
        );
      fetchEmail.mockClear();
      const answer = await invite(email);
      const mails = fetchEmail.mock.calls.map(([, request]) => recipient(request?.body));
      expect(mails, person.who).toEqual(person.sent ? [email] : []);
      return answer;
    });
    expect(answers[0]?.target).toBe("/team?notice=invite-sent");
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    // However the owner types it.
    fetchEmail.mockClear();
    expect(await invite(" Invite-Lifted@Example.test ")).toEqual(answers[0]);
    expect(fetchEmail.mock.calls.map(([, request]) => recipient(request?.body))).toEqual([
      "invite-lifted@example.test",
    ]);

    // When the look for their account fails, nothing goes, and the owner reads what they read
    // for any email that failed.
    const failed = async (email: string) => {
      fetchEmail.mockClear();
      return invite(email);
    };
    fetchEmail.mockRejectedValue(new Error("the mail service is down"));
    const down = await failed("invite-unlisted@example.test");
    expect(down.target).toBe("/team?error=invite-email-failed");
    expect(fetchEmail).toHaveBeenCalledOnce();
    fetchEmail.mockImplementation(async () => Response.json({ MessageID: "synthetic" }));
    const pool = getEggheadMysqlPool();
    const query = pool.query.bind(pool);
    let looks = 0;
    const spy = vi.spyOn(pool, "query").mockImplementation((...input: unknown[]) => {
      const sql: unknown = Reflect.get(Object(input[0]), "sql");
      if (sql === "SELECT email FROM egghead_User WHERE email = ? LIMIT 1") {
        looks += 1;
        throw new Error("synthetic");
      }
      return Reflect.apply(query, pool, input);
    });
    onTestFinished(() => spy.mockRestore());
    expect(await failed("invite-lifted@example.test")).toEqual(down);
    expect(looks).toBe(1);
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(await tokenCount()).toBe(0);
  },
);

// Someone deleted a spare account, then moved the account they pay with onto its
// address. The lift lets that account in. It must not hand it anything of the
// spare's, or turn any mail back on that they don't ask for, but a team owner's invitation.
it.skipIf(!mysqlUrl)(
  "a lifted kept account signs in with its own access, and nothing of the deleted account comes back",
  async () => {
    if (!mysqlUrl) throw new Error("Native MySQL only");
    const { NextRequest } = await import("next/server");
    const { GET, POST } = await import("../../src/app/api/auth/[...nextauth]/route");
    const { sendEmail } = await import("../../src/coursebuilder/email-delivery");
    const { KEPT_EMAIL, KEPT_ID, openKeptAccount } = await import("./kept-account-lift");
    const kept = await openKeptAccount(mysqlUrl, KEY);
    const requestLink = async () => {
      const csrf = await GET(new NextRequest(`${BASE}/api/auth/csrf`));
      const body: unknown = await csrf.json();
      const csrfToken = String(Reflect.get(Object(body), "csrfToken"));
      const cookie = csrf.headers
        .getSetCookie()
        .map((value) => value.split(";").at(0))
        .join("; ");
      fetchEmail.mockClear();
      await POST(
        new NextRequest(`${BASE}/api/auth/signin/postmark`, {
          method: "POST",
          headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email: KEPT_EMAIL, csrfToken, callbackUrl: BASE }),
        }),
      );
      return fetchEmail.mock.calls.length;
    };
    try {
      await kept.seed();
      const start = await kept.everything();
      expect(await requestLink()).toBe(0);
      expect(await kept.bridge()).toEqual({ subjects: [], written: 0 });
      expect(await kept.everything()).toEqual(start);

      expect(await kept.lift()).toEqual({ lifted: 1, liftedKept: 1, alreadyApplied: 0 });
      // The export still has the spare's course and basic access. Nobody gets them.
      expect(await kept.bridge()).toEqual({ subjects: ["20"], written: 1 });
      expect(await requestLink()).toBe(1);
      const mail = fetchEmail.mock.calls[0]?.[1]?.body;
      if (typeof mail !== "string") throw new Error("Expected the Postmark request body");
      const text = String(Reflect.get(Object(JSON.parse(mail)), "TextBody"));
      const link = /https:\/\/\S+\/api\/auth\/callback\/\S+/.exec(text)?.[0];
      if (!link) throw new Error("The sign-in email has no link");
      // The first request only sends the browser back, and changes nothing.
      const mailed = await kept.everything();
      const first = await GET(new NextRequest(link));
      expect(first.status).toBe(307);
      expect(await kept.everything()).toEqual(mailed);
      const again = first.headers.get("location");
      if (!again) throw new Error("The first request has no way back");
      await GET(new NextRequest(new URL(again, link)));

      const after = await kept.everything();
      const added = (table: string) =>
        (after.get(table) ?? [])
          .filter((row) => !start.get(table)?.includes(row))
          .map((row): Record<string, unknown> => Object(JSON.parse(row)));
      const removed = [...start].flatMap(([table, rows]) =>
        rows.filter((row) => !after.get(table)?.includes(row)).map(() => table),
      );
      // Two rows changed in place: the suppression row, and the member's own
      // user row, now verified. The rest are new. A used sign-in link keeps its
      // row for a short while, as it does for everyone.
      expect(removed.toSorted()).toEqual(["ErasureSuppression", "User"]);
      expect([...after.keys()].filter((table) => added(table).length).toSorted()).toEqual([
        "Entitlement",
        "ErasureSuppression",
        "ErasureSuppressionAudit",
        "Session",
        "User",
        "VerificationToken",
      ]);
      expect(added("User")).toEqual([
        expect.objectContaining({ id: KEPT_ID, email: KEPT_EMAIL, name: null }),
      ]);
      expect(added("Session")).toEqual([expect.objectContaining({ userId: KEPT_ID })]);
      expect(added("Entitlement")).toEqual([
        expect.objectContaining({ sourceType: "rails_account_subscription" }),
      ]);

      // Ordinary mail still refuses the address. An invitation reaches it.
      fetchEmail.mockClear();
      expect(
        await sendEmail(
          { from: "a@example.test", to: KEPT_EMAIL, subject: "News", text: "t", html: "h" },
          { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log: () => {} },
        ),
      ).toEqual({ status: "erased" });
      boundary.requestHeaders.set(
        "cookie",
        "authjs.session-token=synthetic-owner-session; __Secure-authjs.session-token=synthetic-owner-session",
      );
      const { inviteTeamMember } = await import("../../src/app/team/actions");
      const form = new FormData();
      form.set("subscriptionId", "synthetic-subscription");
      form.set("email", KEPT_EMAIL);
      await actionResponse(() => inviteTeamMember(form));
      expect(fetchEmail).toHaveBeenCalledOnce();
      expect((await kept.everything()).get("CommunicationPreference")).toEqual(
        start.get("CommunicationPreference"),
      );
    } finally {
      await kept.close();
    }
  },
);

// Hardening (auth-logger-redact, 2026-12-17): a failed adapter call in the real
// email-link callback, in full-auth mode, would print the email and token
// through Auth.js's default logger. Offline only: CI's native MySQL can't be made to fail.
it.skipIf(Boolean(mysqlUrl))(
  "the real email-link callback's adapter failure logs no email, token or link",
  async () => {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../src/app/api/auth/[...nextauth]/route");
    const token = "synthetic0callback0token0f00d";
    const lines: string[] = [];
    const keep = (...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      );
    };
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(keep),
    );
    boundary.failTokenReads = true;
    try {
      await GET(
        new NextRequest(
          `${BASE}/api/auth/callback/postmark?callbackUrl=${encodeURIComponent(BASE)}&token=${token}&email=${encodeURIComponent(NORMAL)}&again=1`,
        ),
      );
    } finally {
      boundary.failTokenReads = false;
      for (const spy of spies) spy.mockRestore();
    }
    // Auth.js did log the failure, as its type only.
    expect(lines).toContain("[auth] Authentication failed type=AdapterError");
    for (const line of lines) {
      expect(line).not.toContain(NORMAL);
      expect(line).not.toContain(encodeURIComponent(NORMAL));
      expect(line).not.toContain(token);
      expect(line).not.toContain("[auth][details]");
      expect(line).not.toContain("token=");
    }
  },
);
