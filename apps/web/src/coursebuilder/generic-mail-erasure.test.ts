import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isImportIdentitySuppressed, suppressionHmac } from "@egghead/core/erasure-suppression";
import { mysqlSuppressionLookup } from "../access/erasure-suppression";
import { getEggheadMysqlPool } from "../db/local-docker";
import { formatMagicSignInLink, formatSuppressedEmail, sendEmail } from "./email-delivery";
import { getCourseBuilderAdapter } from "../db/adapter";
import { createVerificationUrl, sendServerEmail } from "@coursebuilder/email/send-server-email";

// Only the external SQL and HTTP boundaries are replaced. The actual app
// sender, suppression predicate and Drizzle adapter execute unchanged.
const ledger = vi.hoisted(() => ({
  digest: "",
  reads: 0,
  sql: 0,
  resolved: "",
  tokenWrites: 0,
  lifted: true,
  liftWrites: 0,
  failRead: false,
  eraseOnToken: false,
}));
vi.mock("mysql2/promise", () => {
  const query = async (input: string | { sql: string }, params: readonly unknown[] = []) => {
    const sql = typeof input === "string" ? input : input.sql;
    ledger.sql++;
    if (["begin", "commit", "rollback"].includes(sql)) return [[], []];
    if (sql.includes("egghead_ErasureSuppression") && ledger.failRead)
      throw new Error("synthetic ledger unavailable");
    if (
      sql.startsWith("update `egghead_ErasureSuppression`") &&
      sql.includes("set `liftedAt` = ?")
    ) {
      expect(params).toContain(ledger.digest);
      ledger.lifted = true;
      ledger.liftWrites++;
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith("update `egghead_ErasureSuppression`") && sql.includes("selfSignIn")) {
      expect(params).toContain(ledger.digest);
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith("insert into `egghead_VerificationToken`")) {
      ledger.tokenWrites++;
      if (ledger.eraseOnToken) ledger.digest = await suppressionHmac(recipient, KEY);
      return [{ affectedRows: 1 }, []];
    }
    if (sql.includes("from `egghead_VerificationToken`")) return [[], []];
    if (sql.includes("from `egghead_User`")) {
      const row = {
        id: "synthetic-mail-user",
        email: ledger.resolved,
        name: "Synthetic",
        role: "user",
        emailVerified: null,
        image: null,
        fields: "{}",
        createdAt: "2026-12-01 00:00:00",
      };
      const projection = sql.slice(7, sql.indexOf(" from "));
      const values = projection.split(", ").map((column) => {
        const name = [...column.matchAll(/`([^`]+)`/g)].at(-1)?.[1];
        const value: unknown = name ? Reflect.get(row, name) : null;
        return value ?? null;
      });
      return [ledger.resolved ? [values] : [], []];
    }
    if (sql.startsWith("SELECT hmac FROM egghead_ErasureSuppression")) {
      ledger.reads++;
      return [
        /WHERE liftedAt IS NULL/.test(sql) && ledger.lifted ? [] : [{ hmac: ledger.digest }],
        [],
      ];
    }
    if (!sql.includes("from `egghead_ErasureSuppression`")) {
      throw new Error("Unexpected SQL outside the synthetic suppression fixture");
    }
    ledger.reads++;
    // The fixture row IS lifted. An old active-only query must not magically
    // find it; only the generic all-tombstone lookup can return this row.
    const activeOnly = /`liftedAt`\s+is\s+null/i.test(sql);
    return [
      (!activeOnly || !ledger.lifted) && params.includes(ledger.digest) ? [[ledger.digest]] : [],
      [],
    ];
  };
  const connection = { query, execute: query, release: () => {} };
  return {
    default: {
      createPool: () => ({
        query,
        execute: query,
        getConnection: async () => connection,
        pool: { on: () => {} },
      }),
    },
  };
});

const KEY = "synthetic-generic-mail-key";
const recipient = "lifted-generic-mail@example.test";
const outbound = {
  from: "fixture@example.test",
  to: recipient,
  subject: "Synthetic generic mail",
  text: "Synthetic body",
  html: "<p>Synthetic body</p>",
};
const fetchEmail = vi.fn<typeof fetch>(async () => Response.json({ MessageID: "synthetic" }));

beforeEach(async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("DATABASE_URL", "mysql://root:synthetic@127.0.0.1:3307/mail_closure_test");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  ledger.digest = await suppressionHmac(recipient, KEY);
  ledger.reads = 0;
  ledger.resolved = "";
  ledger.tokenWrites = 0;
  ledger.sql = 0;
  ledger.lifted = true;
  ledger.liftWrites = 0;
  ledger.failRead = false;
  ledger.eraseOnToken = false;
  fetchEmail.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("a lifted source HMAC alone remains import-held without source-bound return proof", async () => {
  const { contains, check } = mysqlSuppressionLookup(getEggheadMysqlPool());
  expect(
    await isImportIdentitySuppressed({
      identities: [{ hmac: ledger.digest, contains }, { email: "ordinary-target@example.test" }],
      check,
    }),
  ).toBe(true);
  expect(ledger.reads).toBe(1);
});

it("a tombstoned stored target cannot borrow an unlisted source HMAC's permission", async () => {
  const { contains, check } = mysqlSuppressionLookup(getEggheadMysqlPool());
  const sourceHmac = await suppressionHmac("ordinary-source@example.test", KEY);
  expect(
    await isImportIdentitySuppressed({
      identities: [{ hmac: sourceHmac, contains }, { email: recipient }],
      check,
    }),
  ).toBe(true);
});

it("Customer.io refuses missing keys and permits an ordinary identity only after the ledger check", async () => {
  const { identifyCustomerIo } = await import("./customer-io");
  const identify = vi.fn(async () => "synthetic-profile");
  expect(
    await identifyCustomerIo({
      contactGuids: [],
      cioIds: [],
      userId: "synthetic",
      email: "ordinary@example.test",
      identify,
    }),
  ).toEqual({
    status: "identified",
    result: "synthetic-profile",
  });
  expect(identify).toHaveBeenCalledTimes(1);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(
    await identifyCustomerIo({
      contactGuids: [],
      cioIds: [],
      userId: "synthetic",
      email: "ordinary@example.test",
      identify,
    }),
  ).toEqual({
    status: "erased",
  });
  expect(identify).toHaveBeenCalledTimes(1);
  expect(warning.mock.calls).toEqual([
    ["erasure_suppression_key_missing: send_refused count=1 alert=erasure-suppression-key-missing"],
  ]);
});

it("disabled previews never log recipient, subject, body or bearer link", () => {
  const preview = formatSuppressedEmail(outbound);
  for (const privateValue of [outbound.from, recipient, outbound.subject, outbound.text]) {
    expect(preview).not.toContain(privateValue);
  }
  expect(preview).toContain("count=1");
  const link = formatMagicSignInLink(
    "https://fixture.example.test/callback?token=synthetic-bearer",
  );
  expect(link).toContain("MAGIC SIGN-IN LINK");
  expect(link).not.toContain("synthetic-bearer");
  expect(link).not.toContain("https://");
});

it("ordinary generic mail sends only after the mandatory ledger check", async () => {
  expect(
    await sendEmail(
      { ...outbound, to: "ordinary@example.test" },
      {
        apiKey: "synthetic-provider-key",
        deliveryEnabled: true,
        fetchEmail,
      },
    ),
  ).toEqual({ status: "sent" });
  expect(ledger.reads).toBe(1);
  expect(fetchEmail).toHaveBeenCalledTimes(1);
});

it("a caller may still restrict an ordinary recipient after the mandatory check", async () => {
  expect(
    await sendEmail(
      { ...outbound, to: "ordinary@example.test" },
      {
        apiKey: "synthetic-provider-key",
        deliveryEnabled: true,
        fetchEmail,
        isSuppressed: async () => true,
        log: () => {},
      },
    ),
  ).toEqual({ status: "erased" });
  expect(ledger.reads).toBe(1);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("ordinary enabled delivery still requires the provider key", async () => {
  await expect(
    sendEmail(
      { ...outbound, to: "ordinary@example.test" },
      {
        apiKey: undefined,
        deliveryEnabled: true,
        fetchEmail,
      },
    ),
  ).rejects.toThrow("POSTMARK_API_KEY");
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("ordinary disabled delivery reports suppression without an HTTP call", async () => {
  const logs: string[] = [];
  expect(
    await sendEmail(
      { ...outbound, to: "ordinary@example.test" },
      {
        apiKey: undefined,
        deliveryEnabled: false,
        fetchEmail,
        log: (message) => logs.push(message),
      },
    ),
  ).toEqual({ status: "suppressed" });
  expect(logs).toHaveLength(1);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("Customer.io identify refuses a lifted tombstone before invoking the producer", async () => {
  const { identifyCustomerIo } = await import("./customer-io");
  const identify = vi.fn(async () => "synthetic-profile");
  expect(
    await identifyCustomerIo({
      contactGuids: [],
      cioIds: [],
      userId: "synthetic",
      email: recipient,
      identify,
    }),
  ).toEqual({
    status: "erased",
  });
  expect(identify).not.toHaveBeenCalled();
});

it("the actual SDK and generic adapter refuse a token for a resolved lifted recipient", async () => {
  ledger.resolved = "résumé@example.test";
  ledger.digest = await suppressionHmac(ledger.resolved, KEY);
  const alias = "re\u0301sume\u0301@example.test";
  const adapter = getCourseBuilderAdapter();
  // The published exact-email patch accepts NFC-equivalent addresses, while
  // Rails HMAC deliberately preserves their distinct original code points.
  expect(await adapter.getUserByEmail?.(alias)).toMatchObject({ email: ledger.resolved });
  await expect(
    createVerificationUrl({
      email: alias,
      adapter,
      emailProvider: {
        id: "fixture",
        type: "email",
        generateVerificationToken: async () => "synthetic-fixed-token",
      },
      authOptions: { secret: "synthetic-auth-secret" },
      baseUrl: "https://fixture.example.test",
    }),
  ).rejects.toThrow("erasure_suppression: verification refused");
  expect(ledger.tokenWrites).toBe(0);
});

it("a missing key refuses generic mail with one counted, PII-free warning", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await sendEmail(outbound, {
    apiKey: "synthetic-provider-key",
    deliveryEnabled: true,
    fetchEmail,
    log: () => {},
    isSuppressed: async () => false,
  });
  expect(result).toEqual({ status: "erased" });
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(ledger.reads).toBe(0);
  expect(warning.mock.calls).toEqual([
    ["erasure_suppression_key_missing: send_refused count=1 alert=erasure-suppression-key-missing"],
  ]);
});

it("a false caller callback cannot permit generic mail to a lifted tombstone", async () => {
  const logs: string[] = [];
  const result = await sendEmail(outbound, {
    apiKey: "synthetic-provider-key",
    deliveryEnabled: true,
    fetchEmail,
    log: (message) => logs.push(message),
    isSuppressed: async () => false,
  });
  expect(result).toEqual({ status: "erased" });
  expect(ledger.reads).toBeGreaterThan(0);
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(logs.join(" ")).not.toContain(recipient);
});

function sdkMail() {
  return sendServerEmail({
    email: recipient,
    adapter: getCourseBuilderAdapter(),
    emailProvider: {
      id: "fixture",
      type: "email",
      from: "fixture@example.test",
      generateVerificationToken: async () => "synthetic-fixed-token",
    },
    authOptions: { secret: "synthetic-auth-secret" },
    baseUrl: "https://fixture.example.test",
    callbackUrl: "https://fixture.example.test/welcome",
    html: async () => "<p>Synthetic</p>",
    text: async () => "Synthetic",
  });
}

it("a ledger failure remains a refusal through the published SDK outer catch, never a fallback send", async () => {
  vi.stubGlobal("fetch", fetchEmail);
  vi.stubEnv("CREATE_USER_ON_LOGIN", "false");
  vi.stubEnv("POSTMARK_API_TOKEN", "synthetic-provider-key");
  vi.stubEnv("SKIP_EMAIL", "false");
  ledger.resolved = recipient;
  ledger.digest = "unlisted";
  ledger.failRead = true;
  await expect(sdkMail()).rejects.toThrow("Unable to sendVerificationRequest");
  expect(ledger.tokenWrites).toBe(0);
  expect(fetchEmail).not.toHaveBeenCalled();
  ledger.failRead = false;
  await sdkMail();
  expect(fetchEmail).toHaveBeenCalledOnce();
});

it("suppression added during token persistence is refused through the actual SDK before delivery", async () => {
  vi.stubGlobal("fetch", fetchEmail);
  ledger.resolved = recipient;
  ledger.digest = "unlisted";
  ledger.eraseOnToken = true;
  await expect(sdkMail()).rejects.toThrow("Unable to sendVerificationRequest");
  expect(ledger.tokenWrites).toBe(1);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("the generic SDK refuses a missing key before any SQL or token writes", async () => {
  vi.stubGlobal("fetch", fetchEmail);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(sdkMail()).rejects.toThrow("Unable to sendVerificationRequest");
  expect(ledger.sql).toBe(0);
  expect(ledger.tokenWrites).toBe(0);
  expect(fetchEmail).not.toHaveBeenCalled();
});

it("an awaited enqueue callback cannot preserve stale delivery permission", async () => {
  ledger.digest = "unlisted";
  const result = await sendEmail(outbound, {
    apiKey: "synthetic",
    deliveryEnabled: true,
    fetchEmail,
    isSuppressed: async () => {
      ledger.digest = await suppressionHmac(recipient, KEY);
      return false;
    },
  });
  expect(result.status).toBe("erased");
  expect(fetchEmail).not.toHaveBeenCalled();
});

/** An allowed address signs in again: the real nonce, and the provider that goes with it. */
async function selfServiceSignIn() {
  const { getErasureSelfService } = await import("./self-service-runtime");
  const service = getErasureSelfService();
  const prepared = await service.prepare(recipient);
  expect(prepared.kind).toBe("allowed");
  if (prepared.kind !== "allowed") throw new Error("Synthetic nonce reservation failed");
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubGlobal("fetch", fetchEmail);
  const { createPostmarkEmailProvider } = await import("./email-provider");
  const raw = createPostmarkEmailProvider(
    { apiKey: "synthetic", from: outbound.from },
    { kind: "self_service", allowance: prepared.allowance, secret: "synthetic-secret" },
  );
  const provider = { ...raw, ...raw.options };
  await provider.sendVerificationRequest({
    identifier: recipient,
    url: "https://fixture.example.test/callback?token=synthetic",
    provider,
    token: "synthetic",
    expires: new Date(Date.now() + 60_000),
    request: new Request("https://fixture.example.test"),
    theme: {},
  });
  return service;
}

it("self-service never asks Postmark to lift a hold: it goes ahead without our block list", async () => {
  ledger.lifted = false;
  fetchEmail.mockImplementationOnce(async () => Response.json({ ErrorCode: 406 }, { status: 422 }));
  await expect(selfServiceSignIn()).rejects.toThrow("Postmark request failed with status 422");
  expect(fetchEmail.mock.calls.map(([url]) => url)).toEqual(["https://api.postmarkapp.com/email"]);
});

it("the real self-service SQL lift restores access but never generic delivery", async () => {
  ledger.lifted = false;
  const { runtimeSuppressionCheck } = await import("../access/erasure-suppression");
  const access = runtimeSuppressionCheck("access");
  expect(await access(recipient)).toBe(true);
  const service = await selfServiceSignIn();
  expect(ledger.tokenWrites).toBe(1);
  expect(fetchEmail).toHaveBeenCalledOnce();
  await service.complete(recipient);
  expect(ledger.liftWrites).toBe(1);
  expect(await access(recipient)).toBe(false);
  expect(
    (await sendEmail(outbound, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail })).status,
  ).toBe("erased");
  expect(fetchEmail).toHaveBeenCalledOnce();
});
