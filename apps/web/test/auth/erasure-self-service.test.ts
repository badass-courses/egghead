import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Auth, skipCSRFCheck } from "@auth/core";
import mysql from "mysql2/promise";
import type { VerificationToken } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";
import PostmarkProvider from "next-auth/providers/postmark";
import {
  createSuppressionCheck,
  suppressionHmac,
  unsuppressedRows,
} from "@egghead/core/erasure-suppression";
import { sendEmail } from "../../src/coursebuilder/email-delivery";
import { guardVerificationToken } from "@egghead/core/erasure-verification";
import { createAuthConfig } from "../../src/coursebuilder/auth-config-factory";
import {
  createErasureSelfService,
  runOwnFormEmailSignIn,
  type SelfServiceStore,
  type LiftEvent,
} from "../../src/coursebuilder/erasure-self-service";
import { bindSelfServiceVerification } from "../../src/coursebuilder/self-service-verification";
import { createMemoryAuthStore } from "./auth-store";

// XState lifecycle sketch: suppressed --OWN_FORM[quota]--> allowance
// allowance --TOKEN[nonce,fresh,unused]/atomic persist--> link_pending
// allowance --EXPIRES--> suppressed (daily quota stays spent)
// link_pending --VERIFIED_EMAIL_CALLBACK--> lifted (audit + PII-free log)
// Public endpoint, invite and import cannot transition the allowance machine.
const EMAIL = "erased.synthetic@example.test";
const KEY = "synthetic-suppression-key";
const SECRET = "synthetic-auth-secret";
const BASE = "https://self-service.example.test";

async function fixture() {
  const auth = createMemoryAuthStore();
  const hmac = await suppressionHmac(EMAIL, KEY);
  const state: {
    liftedAt: Date | null;
    liftedSource: string | null;
    requestedAt: Date | null;
    expiresAt: Date | null;
    nonce: string | null;
    tokenHash: string | null;
  } = {
    liftedAt: null,
    liftedSource: null,
    requestedAt: null,
    expiresAt: null,
    nonce: null,
    tokenHash: null,
  };
  let now = new Date();
  let tokenWrites = 0;
  const links: string[] = [];
  const logs: LiftEvent[] = [];
  const createToken = auth.adapter.createVerificationToken?.bind(auth.adapter);
  assert.ok(createToken);
  const store: SelfServiceStore = {
    reserve: async (input) => {
      assert.equal(input.hmac, hmac);
      if (state.liftedAt) return "not_suppressed";
      if (state.requestedAt && state.requestedAt > input.rateLimitBefore) return "limited";
      state.requestedAt = input.at;
      state.expiresAt = input.expiresAt;
      state.nonce = input.nonce;
      state.tokenHash = null;
      return "reserved";
    },
    createToken: async (input) => {
      if (
        state.liftedAt ||
        state.nonce !== input.nonce ||
        !state.expiresAt ||
        state.expiresAt <= input.at ||
        state.tokenHash !== null
      )
        throw new Error("Allowance unavailable");
      state.tokenHash = input.token.token;
      tokenWrites++;
      await createToken(input.token);
      return input.token;
    },
    lift: async (input) => {
      assert.equal(input.hmac, hmac);
      if (state.liftedAt) return false;
      state.liftedAt = input.at;
      state.liftedSource = "self sign-in";
      return true;
    },
  };
  const service = createErasureSelfService({
    store,
    key: () => KEY,
    now: () => now,
    nonce: () => crypto.randomUUID(),
    log: (event) => logs.push(event),
  });
  const isSuppressed = async () => state.liftedAt === null;
  const adapter = {
    ...auth.adapter,
    createVerificationToken: guardVerificationToken(
      isSuppressed,
      async (token: VerificationToken) => createToken(token),
    ),
  };
  const deliver = async ({ url }: { url: string }) => {
    links.push(url);
  };
  const config: NextAuthConfig & { skipCSRFCheck: typeof skipCSRFCheck } = {
    ...createAuthConfig({
      adapter,
      providers: [
        PostmarkProvider({
          apiKey: "synthetic",
          from: "fixture@example.test",
          sendVerificationRequest: async (params) => {
            if (!(await isSuppressed())) await deliver(params);
          },
        }),
      ],
      secret: SECRET,
      onVerifiedEmailSignIn: service.complete,
    }),
    basePath: "/api/auth",
    logger: { error: () => {} },
    skipCSRFCheck,
  };
  async function start(configForRequest: NextAuthConfig) {
    return Auth(
      new Request(`${BASE}/api/auth/signin/postmark`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: EMAIL, callbackUrl: BASE }),
      }),
      configForRequest,
    );
  }
  const submit = () =>
    runOwnFormEmailSignIn({
      email: EMAIL,
      service,
      checkEmail: async () =>
        new Response(null, { status: 302, headers: { location: "/check-your-email" } }),
      signIn: (allowance) => {
        if (!allowance) return start(config);
        return start({
          ...config,
          adapter: { ...adapter, createVerificationToken: allowance.issue },
          providers: [
            PostmarkProvider({
              apiKey: "synthetic",
              from: "fixture@example.test",
              maxAge: 900,
              sendVerificationRequest: bindSelfServiceVerification({
                allowance,
                secret: SECRET,
                deliver,
              }),
            }),
          ],
        });
      },
    });
  return {
    state,
    logs,
    links,
    service,
    store,
    config,
    start,
    submit,
    isSuppressed,
    tokenWrites: () => tokenWrites,
    snapshot: () => ({ ...state }),
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

void test("our form sends one link without lifting; the verified email callback lifts and logs without PII", async () => {
  const f = await fixture();
  const response = await f.submit();
  assert.equal(response.status, 302);
  assert.equal(f.links.length, 1);
  assert.equal(f.tokenWrites(), 1);
  assert.equal(f.state.liftedAt, null);
  assert.equal(await f.isSuppressed(), true);
  const link = f.links[0];
  assert.ok(link);
  await Auth(new Request(link), f.config);
  const liftedAt = f.snapshot().liftedAt;
  assert.ok(liftedAt);
  assert.equal(f.state.liftedSource, "self sign-in");
  assert.equal(await f.isSuppressed(), false);
  assert.equal(f.logs.length, 1);
  assert.deepEqual(f.logs[0], {
    event: "erasure_suppression_lifted",
    at: liftedAt.toISOString(),
    source: "self sign-in",
  });
  assert.ok(!JSON.stringify(f.logs).includes(EMAIL));
  assert.ok(!JSON.stringify(f.logs).includes(await suppressionHmac(EMAIL, KEY)));
  await f.submit();
  assert.equal(
    f.links.length,
    2,
    "a lifted address resumes ordinary sign-in mail without the quota",
  );
  assert.equal(f.logs.length, 1);
});

void test("a second own-form attempt the same day sends nothing and shows check-your-email", async () => {
  const f = await fixture();
  await f.submit();
  f.advance(16 * 60 * 1000);
  const response = await f.submit();
  assert.equal(response.headers.get("location"), "/check-your-email");
  assert.equal(f.links.length, 1);
  assert.equal(f.tokenWrites(), 1);
  assert.equal(f.state.liftedAt, null);
  assert.equal((await f.service.prepare(` ${EMAIL.toUpperCase()} `)).kind, "limited");
  f.advance(24 * 60 * 60 * 1000);
  await f.submit();
  assert.equal(f.links.length, 2);
});
void test("public Auth.js email endpoint cannot consume even a pending own-form allowance", async () => {
  const f = await fixture();
  const prepared = await f.service.prepare(EMAIL);
  assert.equal(prepared.kind, "allowed");
  await f.start(f.config);
  assert.equal(f.links.length, 0);
  assert.equal(f.state.tokenHash, null);
  assert.equal(f.state.liftedAt, null);
});
void test("invites, keyed lifecycle mail and imports remain blocked after the verified account lift", async (t) => {
  const names = ["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "EGGHEAD_RUNTIME", "DATABASE_URL"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
  process.env["EGGHEAD_RUNTIME"] = "local";
  process.env["DATABASE_URL"] = "mysql://root:synthetic@127.0.0.1:3307/erasure_self_service_test";
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const ledger = new Set([await suppressionHmac(EMAIL, KEY)]);
  const importCheck = createSuppressionCheck({
    purpose: "import",
    key: () => KEY,
    contains: async (hmac) => ledger.has(hmac),
  });
  const rows = [{ email: EMAIL }, { email: "kept@example.test" }];
  const f = await fixture();
  // Keep real generic delivery/Drizzle/predicate; substitute only the SQL
  // transport for this synthetic ledger, including the lift-filter behavior.
  const descriptor = Object.getOwnPropertyDescriptor(mysql, "createPool");
  assert.ok(descriptor);
  Object.defineProperty(mysql, "createPool", {
    ...descriptor,
    value: () => ({
      query: async (input: string | { sql: string }, params: readonly unknown[] = []) => {
        const sql = typeof input === "string" ? input : input.sql;
        const digest = [...ledger][0];
        const matched =
          digest !== undefined &&
          params.includes(digest) &&
          !(f.state.liftedAt && sql.includes("is null"));
        return [matched ? [[digest]] : [], []];
      },
    }),
  });
  t.after(() => {
    Object.defineProperty(mysql, "createPool", descriptor);
  });
  await f.submit();
  const createToken = f.config.adapter?.createVerificationToken?.bind(f.config.adapter);
  assert.ok(createToken);
  await assert.rejects(
    async () =>
      createToken({
        identifier: EMAIL,
        token: "synthetic-invite",
        expires: new Date(Date.now() + 1000),
      }),
    /verification refused/,
  );
  let network = 0;
  const ordinaryMail = () =>
    sendEmail(
      {
        from: "fixture@example.test",
        to: EMAIL,
        subject: "synthetic lifecycle",
        html: "fixture",
        text: "fixture",
      },
      {
        apiKey: "synthetic",
        deliveryEnabled: true,
        // Becomes false after the lift: it must not override the generic fence.
        isSuppressed: f.isSuppressed,
        log: () => {},
        fetchEmail: async () => {
          network++;
          return new Response(null, { status: 200 });
        },
      },
    );
  assert.equal((await ordinaryMail()).status, "erased");
  assert.equal(network, 0);
  assert.deepEqual(await unsuppressedRows(rows, importCheck), [{ email: "kept@example.test" }]);
  const link = f.links[0];
  assert.ok(link);
  await Auth(new Request(link), f.config);
  assert.equal((await ordinaryMail()).status, "erased");
  assert.equal(network, 0);
  assert.deepEqual(await unsuppressedRows(rows, importCheck), [{ email: "kept@example.test" }]);
  assert.equal(await f.isSuppressed(), false, "the requested-link account lift still completes");
});
void test("one capability permits exactly one token and one email under concurrent callbacks", async () => {
  const f = await fixture();
  const prepared = await f.service.prepare(EMAIL);
  assert.equal(prepared.kind, "allowed");
  if (prepared.kind !== "allowed") throw new Error("Missing capability");
  const token: VerificationToken = {
    identifier: EMAIL,
    token: createHash("sha256").update("synthetic").digest("hex"),
    expires: new Date(Date.now() + 1000),
  };
  let sends = 0;
  await Promise.all([
    prepared.allowance.issue(token),
    prepared.allowance.issue(token),
    prepared.allowance.deliver(token, async () => {
      sends++;
    }),
    prepared.allowance.deliver(token, async () => {
      sends++;
    }),
  ]);
  assert.equal(f.tokenWrites(), 1);
  assert.equal(sends, 1);
  await assert.rejects(
    prepared.allowance.issue({ ...token, token: "different-token" }),
    /already used/,
  );
  await assert.rejects(
    prepared.allowance.issue({ ...token, identifier: "other@example.test" }),
    /identity mismatch/,
  );
});
void test("expired or failed allowances cannot send and do not reset the daily limit", async () => {
  const f = await fixture();
  const prepared = await f.service.prepare(EMAIL);
  if (prepared.kind !== "allowed") throw new Error("Missing capability");
  f.advance(15 * 60 * 1000);
  let sends = 0;
  const token = {
    identifier: EMAIL,
    token: "synthetic-hash",
    expires: new Date(Date.now() + 1000),
  };
  await assert.rejects(
    prepared.allowance.deliver(token, async () => {
      sends++;
    }),
    /Allowance unavailable/,
  );
  assert.equal(sends, 0);
  assert.equal((await f.service.prepare(EMAIL)).kind, "limited");
});
void test("concurrent own-form attempts reserve one allowance and send one email", async () => {
  const f = await fixture();
  await Promise.all([f.submit(), f.submit(), f.submit()]);
  assert.equal(f.links.length, 1);
  assert.equal(f.tokenWrites(), 1);
});
void test("token persistence failure sends nothing and spends no second email that day", async () => {
  const f = await fixture();
  f.store.createToken = async () => {
    throw new Error("Synthetic token persistence fault");
  };
  await f.submit();
  assert.equal(f.links.length, 0);
  assert.equal(f.tokenWrites(), 0);
  assert.equal(f.state.liftedAt, null);
  assert.equal((await f.submit()).headers.get("location"), "/check-your-email");
});
void test("OAuth sign-in does not lift email suppression", async () => {
  const f = await fixture();
  await f.config.callbacks?.signIn?.({
    user: { id: "synthetic-oauth-user", email: EMAIL, emailVerified: null },
    account: { provider: "github", providerAccountId: "synthetic", type: "oauth" },
    profile: { email: EMAIL },
  });
  assert.equal(f.state.liftedAt, null);
  assert.equal(f.logs.length, 0);
});
void test("invalid and replayed links never lift again or add another audit log", async () => {
  const f = await fixture();
  await f.submit();
  const link = f.links[0];
  assert.ok(link);
  const invalid = new URL(link);
  invalid.searchParams.set("token", "wrong");
  await Auth(new Request(invalid), f.config);
  assert.equal(f.state.liftedAt, null);
  assert.equal(f.logs.length, 0);
  // Auth.js consumes an invalid identifier/token pair only if it finds that pair;
  // the real token remains valid after this unrelated invalid request.
  await Auth(new Request(link), f.config);
  assert.equal(f.logs.length, 1);
  await Auth(new Request(link), f.config);
  assert.equal(f.logs.length, 1);
});
