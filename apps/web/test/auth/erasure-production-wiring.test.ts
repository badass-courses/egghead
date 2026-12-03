import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ResponseCookie } from "next/dist/compiled/@edge-runtime/cookies";
import { suppressionHmac } from "@egghead/core/erasure-suppression";

// Only external platform/transport boundaries are replaced. In particular the
// form action, NextAuth, app adapter, suppression checker and sender are REAL.
const boundary = vi.hoisted(() => ({
  digest: "",
  lifted: false,
  cookies: new Map<string, { value: string; options: unknown }>(),
  responseHeaders: new Headers(),
  cookieReads: new Array<string>(),
  requestHeaders: new Headers({
    host: "production-wiring.example.test",
    "x-forwarded-proto": "https",
  }),
  writes: new Array<string>(),
  tokens: new Map<string, { identifier: string; token: string; expires: Date }>(),
  fetchStripeClients: new WeakSet<object>(),
  githubId: 90001,
  githubEmail: "ordinary-wiring@example.test",
}));
vi.mock("next/headers", () => ({
  headers: async () => boundary.requestHeaders,
  cookies: async () => {
    const { ResponseCookies } = await import("next/dist/compiled/@edge-runtime/cookies");
    const jar = new ResponseCookies(boundary.responseHeaders);
    return {
      get: (name: string) => {
        boundary.cookieReads.push(name);
        const entry = boundary.cookies.get(name);
        return entry ? { name, value: entry.value } : undefined;
      },
      delete: (name: string) => {
        boundary.cookies.delete(name);
        jar.delete(name);
      },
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
    if (sql.startsWith("update `egghead_ErasureSuppression`")) return [{ affectedRows: 0 }, []];
    if (sql.includes("FROM egghead_ErasureSuppression"))
      return [
        [
          {
            hmac: boundary.digest,
            liftEpoch: boundary.lifted ? Date.parse("2026-11-01T00:00:00Z") / 1000 : null,
          },
        ],
        [],
      ];
    if (sql.includes("from `egghead_ErasureSuppression`"))
      return [
        (!sql.includes(" where ") || params.includes(boundary.digest)) &&
        !(boundary.lifted && sql.includes("is null"))
          ? [[boundary.digest, boundary.lifted ? Date.parse("2026-11-01T00:00:00Z") / 1000 : null]]
          : [],
        [],
      ];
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
    default: { createPool: () => ({ ...connection, getConnection: async () => connection }) },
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
  if (url.href === "https://github.com/login/oauth/access_token")
    return Response.json({
      access_token: "synthetic-github-token",
      token_type: "bearer",
      scope: "read:user user:email",
    });
  if (url.href === "https://api.github.com/user")
    return Response.json({
      id: boundary.githubId,
      login: "synthetic-linked",
      email: boundary.githubEmail,
      name: "Synthetic",
      avatar_url: "https://example.test/avatar.png",
    });
  if (url.href === "https://api.github.com/user/emails")
    return Response.json([
      { email: boundary.githubEmail, verified: true, primary: true, visibility: "private" },
    ]);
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

async function liftTombstone() {
  boundary.lifted = true;
  if (mysqlUrl) {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = ? WHERE hmac = ?",
      [new Date("2026-11-01"), boundary.digest],
    );
  }
}

it("actual web SQL keeps an import snapshot but re-reads requested-link lift state", async () => {
  const { runtimeSuppressionCheck } = await import("../../src/access/erasure-suppression");
  const snapshot = runtimeSuppressionCheck("import");
  await expect(snapshot(EMAIL)).resolves.toBe(true);
  await expect(runtimeSuppressionCheck("send")(EMAIL)).resolves.toBe(true);
  await liftTombstone();
  await expect(runtimeSuppressionCheck("send")(EMAIL)).resolves.toBe(false);
  await expect(snapshot(EMAIL)).resolves.toBe(true);
  await expect(runtimeSuppressionCheck("marketing")(EMAIL)).resolves.toBe(true);
  const { sendEmail, sendSignInEmail } = await import("../../src/coursebuilder/email-delivery");
  const email = {
    from: "fixture@example.test",
    to: EMAIL,
    subject: "synthetic",
    text: "synthetic",
    html: "synthetic",
  };
  await expect(
    sendEmail(email, {
      apiKey: "synthetic",
      fetchEmail,
      isSuppressed: async () => false,
      log: () => {},
    }),
  ).resolves.toEqual({ status: "erased" });
  await expect(sendSignInEmail(email, { apiKey: "synthetic", fetchEmail })).resolves.toEqual({
    status: "sent",
  });
  expect(fetchEmail).toHaveBeenCalledOnce();
});
it.each(["false", "true"])(
  "actual web identity operations fail closed without key, registration block=%s",
  async (flag) => {
    const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", flag);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    await expect(getCourseBuilderAdapter().findOrCreateUser(EMAIL)).rejects.toThrow(
      "identity configuration missing",
    );
    await expect(getCourseBuilderAdapter().getUserByEmail?.(EMAIL)).rejects.toThrow(
      "identity configuration missing",
    );
  },
);
it("actual non-beta auth adapter falls back to strict SDK tokens, not requested links", async () => {
  const { getAuthCourseBuilderAdapter, getCourseBuilderAdapter } =
    await import("../../src/db/adapter");
  expect(getAuthCourseBuilderAdapter()).toBe(getCourseBuilderAdapter());
  await liftTombstone();
  const token = { identifier: EMAIL, token: "synthetic-refused", expires: new Date("2030-01-01") };
  await expect(getAuthCourseBuilderAdapter().createVerificationToken?.(token)).rejects.toThrow(
    "verification refused",
  );
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(getAuthCourseBuilderAdapter().createVerificationToken?.(token)).rejects.toThrow(
    "verification refused",
  );
});
it("actual web account reads/finds allow the lifted returning buyer but not an active tombstone", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", "true");
  const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
  const adapter = getCourseBuilderAdapter();
  await expect(adapter.getUserByEmail?.(EMAIL)).rejects.toThrow("identity operation refused");
  await expect(adapter.findOrCreateUser(EMAIL)).rejects.toThrow("identity operation refused");
  await liftTombstone();
  await expect(adapter.getUserByEmail?.(EMAIL)).resolves.toMatchObject({ email: EMAIL });
  await expect(adapter.findOrCreateUser(EMAIL)).resolves.toMatchObject({
    user: { email: EMAIL },
    isNewUser: false,
  });
});
it.skipIf(!mysqlUrl)(
  "native web buyer identity creation is permitted after lift, not import recreation",
  async () => {
    vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", "true");
    const email = "new-returned-buyer@example.test";
    const hmac = await suppressionHmac(email, KEY);
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, ?, ?)",
      [hmac, "buyer_fixture", new Date("2026-11-01")],
    );
    const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
    await expect(getCourseBuilderAdapter().findOrCreateUser(email)).resolves.toMatchObject({
      user: { email },
      isNewUser: true,
    });
    await expect(getCourseBuilderAdapter().findOrCreateUser(email)).resolves.toMatchObject({
      user: { email },
      isNewUser: false,
    });
    const { runtimeSuppressionCheck } = await import("../../src/access/erasure-suppression");
    await expect(runtimeSuppressionCheck("import")(email)).resolves.toBe(true);
  },
);

it.skipIf(!mysqlUrl)(
  "standard full Auth.js requested email works without the key for an existing user only",
  async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { requestEmailLink, linkFromText, consumeEmailLink, verifyRequestResponse } =
      await import("./requested-email-flow");
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    const countUsers = async () => {
      const [rows] = await getEggheadMysqlPool().query<
        Array<import("mysql2").RowDataPacket & { count: number }>
      >("SELECT COUNT(*) AS count FROM egghead_User");
      return rows[0]?.count;
    };
    const before = await countUsers();
    const knownResponse = await requestEmailLink(authConfig, {
      base: BASE,
      provider: "postmark",
      email: NORMAL,
    });
    expect(fetchEmail).toHaveBeenCalledOnce();
    const body = fetchEmail.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Missing synthetic mail payload");
    const payload: unknown = JSON.parse(body);
    const text: unknown =
      payload && typeof payload === "object" ? Reflect.get(payload, "TextBody") : undefined;
    if (typeof text !== "string") throw new Error("Missing synthetic mail text");
    const link = linkFromText(text);
    const anonymousCookie = "egghead-anonymous-completions-v1";
    boundary.cookies.set(anonymousCookie, { value: '["synthetic-unclaimed-lesson"]', options: {} });
    expect((await consumeEmailLink(authConfig, link, BASE)) === NORMAL).toBe(true);
    expect(boundary.cookieReads).not.toContain(anonymousCookie);
    expect(boundary.cookies.get(anonymousCookie)?.value).toBe('["synthetic-unclaimed-lesson"]');
    expect(await countUsers()).toBe(before);
    fetchEmail.mockClear();
    const unknownResponse = await requestEmailLink(authConfig, {
      base: BASE,
      provider: "postmark",
      email: "new-missing-key@example.test",
    });
    expect(await verifyRequestResponse(unknownResponse)).toEqual(
      await verifyRequestResponse(knownResponse),
    );
    expect(knownResponse.headers.get("location")).toContain("/api/auth/verify-request");
    expect(await tokenCount("new-missing-key@example.test")).toBe(0);
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(await countUsers()).toBe(before);
    const { getSignInCourseBuilderAdapter } = await import("../../src/db/adapter");
    const requested = getSignInCourseBuilderAdapter();
    const create = requested.createUser?.bind(requested);
    if (!create) throw new Error("Requested creator missing");
    await expect(
      create({ email: "new-missing-key@example.test", name: null, emailVerified: null }),
    ).rejects.toThrow("Existing account required");
    expect(await countUsers()).toBe(before);
  },
);

it.skipIf(!mysqlUrl)(
  "standard missing-key OAuth completes CSRF/state/callback/session ONLY for an existing provider link",
  async () => {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    const pool = getEggheadMysqlPool();
    const [rows] = await pool.query<Array<import("mysql2").RowDataPacket & { id: string }>>(
      "SELECT id FROM egghead_User WHERE email = ?",
      [NORMAL],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error("Missing synthetic existing OAuth user");
    await pool.execute(
      "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, ?, ?, ?)",
      [id, "oauth", "github", "90001"],
    );
    const counts = async () => {
      const [result] = await pool.query<
        Array<import("mysql2").RowDataPacket & { users: number; accounts: number }>
      >(
        "SELECT (SELECT COUNT(*) FROM egghead_User) AS users, (SELECT COUNT(*) FROM egghead_Account) AS accounts",
      );
      return result[0];
    };
    const before = await counts();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { oauthRequestFlow } = await import("./oauth-request-flow");
    const flow = () =>
      oauthRequestFlow(authConfig, {
        base: BASE,
        provider: "github",
        authorizeOrigin: "https://github.com",
      });
    const linked = await flow();
    expect(linked.landed.pathname).toBe("/profile");
    expect(linked.sessionUserId).toBe(id);
    expect(linked.sessionEmail).toBe(NORMAL);
    boundary.githubId = 90002; // Existing mailbox is not authority to link a new provider account.
    const newLink = await flow();
    expect(newLink.sessionUserId).toBeUndefined();
    expect(newLink.landed.searchParams.get("error")).toBe("AccessDenied");
    boundary.githubId = 90003;
    boundary.githubEmail = "unknown-oauth@example.test";
    const newUser = await flow();
    expect(newUser.sessionUserId).toBeUndefined();
    expect(newUser.landed.searchParams.get("error")).toBe("AccessDenied");
    expect(await counts()).toEqual(before);
    const { getSignInCourseBuilderAdapter } = await import("../../src/db/adapter");
    const signInAdapter = getSignInCourseBuilderAdapter();
    const link = signInAdapter.linkAccount?.bind(signInAdapter);
    if (!link) throw new Error("Missing auth linker");
    await expect(
      link({ userId: id, type: "oauth", provider: "github", providerAccountId: "90004" }),
    ).rejects.toThrow("Existing provider link required");
    expect(await counts()).toEqual(before);
  },
);

// Expected lowercases were checked with Ruby String#strip.downcase, including
// its non-contextual Greek sigma and unchanged NFC/NFD code-point sequences.
it.skipIf(!mysqlUrl).each(
  [
    { stored: "MiXeD", request: "mIXeD", normalized: "mixed" },
    { stored: "LÓGIN-NFC", request: "LÓGIN-NFC", normalized: "lógin-nfc" },
    { stored: "LO\u0301GIN-NFD", request: "LO\u0301GIN-NFD", normalized: "lo\u0301gin-nfd" },
    { stored: "ΜΟΣ", request: "ΜΟΣ", normalized: "μοσ" },
  ].flatMap((vector) =>
    (["keyed", "missing-key"] as const).map((mode) => Object.assign({ mode }, vector)),
  ),
)(
  "standard $mode request/click/session preserves the stored Rails identity: $stored",
  async (vector) => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const stored = `${vector.stored}-${suffix}@example.test`;
    const requested = ` \t${vector.request}-${suffix}@example.test\r\n`;
    const normalized = `${vector.normalized}-${suffix}@example.test`;
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().execute(
      "INSERT INTO egghead_User (id, email, emailVerified, fields) VALUES (?, ?, CURRENT_TIMESTAMP(3), ?)",
      [`identity-${suffix}`, stored, "{}"],
    );
    if (vector.mode === "missing-key")
      vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { requestEmailLink, linkFromText, consumeEmailLink } =
      await import("./requested-email-flow");
    const response = await requestEmailLink(authConfig, {
      base: BASE,
      provider: "postmark",
      email: requested,
    });
    expect(response.headers.get("location")).toContain("/api/auth/verify-request");
    expect(fetchEmail).toHaveBeenCalledOnce();
    const body = fetchEmail.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Missing synthetic mail payload");
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== "object") throw new Error("Invalid synthetic mail payload");
    expect(Reflect.get(payload, "To")).toBe(normalized);
    const text: unknown = Reflect.get(payload, "TextBody");
    if (typeof text !== "string") throw new Error("Missing synthetic mail text");
    expect(await consumeEmailLink(authConfig, linkFromText(text), BASE)).toBe(stored);
  },
);

it.skipIf(!mysqlUrl)(
  "a keyed SDK NFC alias cannot bypass the stored recipient's active tombstone",
  async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const stored = `lógin-${suffix}@example.test`;
    const alias = `lo\u0301gin-${suffix}@example.test`;
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().execute(
      "INSERT INTO egghead_User (id, email, emailVerified, fields) VALUES (?, ?, CURRENT_TIMESTAMP(3), ?)",
      [`alias-${suffix}`, stored, "{}"],
    );
    await getEggheadMysqlPool().execute(
      "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, ?)",
      [await suppressionHmac(stored, KEY), "synthetic_nfc_alias"],
    );
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { requestEmailLink } = await import("./requested-email-flow");
    const identityCounts = async () => {
      const [rows] = await getEggheadMysqlPool().query<Array<import("mysql2").RowDataPacket>>(
        "SELECT (SELECT COUNT(*) FROM egghead_User) AS users, (SELECT COUNT(*) FROM egghead_VerificationToken) AS tokens",
      );
      return rows;
    };
    const before = await identityCounts();
    const response = await requestEmailLink(authConfig, {
      base: BASE,
      provider: "postmark",
      email: alias,
    });
    expect(response.headers.get("location")).toContain("/api/auth/verify-request");
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(await identityCounts()).toEqual(before);
    expect(await tokenCount(alias)).toBe(0);
  },
);

it.skipIf(!mysqlUrl)(
  "a lifted standard form user uses the ordinary path, not the once-per-day allowance",
  async () => {
    await liftTombstone();
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    const reservation = async () => {
      const [rows] = await getEggheadMysqlPool().query<
        Array<import("mysql2").RowDataPacket & { n: string | null }>
      >("SELECT selfSignInNonce AS n FROM egghead_ErasureSuppression WHERE hmac = ?", [
        boundary.digest,
      ]);
      return rows[0]?.n;
    };
    const before = await reservation();
    await formResponse(EMAIL);
    expect(fetchEmail).toHaveBeenCalledOnce();
    expect(await tokenCount(EMAIL)).toBe(1);
    expect(await reservation()).toBe(before);
  },
);

it.skipIf(!mysqlUrl)(
  "a verified web link issued before erasure cannot sign in after erasure",
  async () => {
    await liftTombstone();
    const { authConfig } = await import("../../src/coursebuilder/auth-config");
    const { requestEmailLink, linkFromText, consumeEmailLink } =
      await import("./requested-email-flow");
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await requestEmailLink(authConfig, { base: BASE, provider: "postmark", email: EMAIL });
    const raw: unknown = fetchEmail.mock.calls[0]?.[1]?.body;
    if (typeof raw !== "string") throw new Error("Missing synthetic mail payload");
    const payload: unknown = JSON.parse(raw);
    const text: unknown =
      payload && typeof payload === "object" ? Reflect.get(payload, "TextBody") : undefined;
    if (typeof text !== "string") throw new Error("Missing synthetic link text");
    await getEggheadMysqlPool().execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = NULL WHERE hmac = ?",
      [boundary.digest],
    );
    await expect(consumeEmailLink(authConfig, linkFromText(text), BASE)).rejects.toThrow(
      "did not establish a synthetic session",
    );
  },
);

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
    GITHUB_CLIENT_ID: "synthetic-github-client",
    GITHUB_CLIENT_SECRET: "synthetic-github-secret",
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
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  vi.stubEnv("EGGHEAD_ERASURE_BLOCK_REGISTRATION", "false");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "0");
  boundary.lifted = false;
  boundary.cookies.clear();
  boundary.cookieReads.length = 0;
  boundary.responseHeaders.delete("set-cookie");
  boundary.requestHeaders.delete("cookie");
  boundary.tokens.clear();
  boundary.writes.length = 0;
  fetchEmail.mockClear();
  boundary.githubId = 90001;
  boundary.githubEmail = NORMAL;
  stripeReads.length = 0;
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", network);
  if (mysqlUrl) {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().query("DELETE FROM egghead_VerificationToken");
    await getEggheadMysqlPool().execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = NULL, liftedSource = NULL WHERE hmac = ?",
      [boundary.digest],
    );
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

it.each([false, true])(
  "the published CourseBuilder sender refuses before sending, account lifted: %s",
  async (lifted) => {
    boundary.lifted = lifted;
    if (mysqlUrl && lifted) {
      const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
      await getEggheadMysqlPool().execute(
        "UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP(3), liftedSource = 'self sign-in' WHERE hmac = ?",
        [boundary.digest],
      );
    }
    const { courseBuilderConfig } = await import("../../src/coursebuilder/config");
    const { sendServerEmail } = await import("@coursebuilder/email/send-server-email");
    const provider = courseBuilderConfig.authConfig.providers
      .map((value) => (typeof value === "function" ? value() : value))
      .find((value) => value.type === "email");
    if (!provider || provider.type !== "email")
      throw new Error("Production email provider missing");
    const configured = { ...provider, ...provider.options };
    // Auth.js permits explicit undefined transport fields; the published SDK
    // uses exact optional properties. Flatten the real config without them.
    const configuredProvider = {
      id: configured.id,
      type: "email" as const,
      ...(configured.name === undefined ? {} : { name: configured.name }),
      ...(configured.from === undefined ? {} : { from: configured.from }),
      ...(configured.maxAge === undefined ? {} : { maxAge: configured.maxAge }),
      ...(configured.secret === undefined ? {} : { secret: configured.secret }),
      ...(configured.server === undefined ? {} : { server: configured.server }),
      ...(configured.generateVerificationToken === undefined
        ? {}
        : { generateVerificationToken: configured.generateVerificationToken }),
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
  },
);

it("the default SDK token adapter fails closed on a missing key before any token write", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  try {
    const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
    await expect(
      getCourseBuilderAdapter().createVerificationToken?.({
        identifier: NORMAL,
        token: "synthetic-sdk-token",
        expires: new Date(Date.now() + 900_000),
      }),
    ).rejects.toThrow("erasure_suppression: verification refused");
    expect(await tokenCount()).toBe(0);
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "erasure_suppression_key_missing: non_transactional_refused count=1",
    );
  } finally {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
    warn.mockRestore();
  }
});

it("the named requested-link adapter still mints for an account-lifted identity", async () => {
  boundary.lifted = true;
  if (mysqlUrl) {
    const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
    await getEggheadMysqlPool().execute(
      "UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP(3), liftedSource = 'self sign-in' WHERE hmac = ?",
      [boundary.digest],
    );
  }
  const { getSignInCourseBuilderAdapter } = await import("../../src/db/adapter");
  await getSignInCourseBuilderAdapter().createVerificationToken?.({
    identifier: EMAIL,
    token: "synthetic-requested-link",
    expires: new Date(Date.now() + 900_000),
  });
  expect(await tokenCount()).toBe(1);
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
  expect(erased.headers.get("location")).toContain("/api/auth/verify-request");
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
  },
);
