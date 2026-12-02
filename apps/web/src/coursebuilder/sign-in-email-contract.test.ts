import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { isReadOnlyBeta } from "../runtime";
import { sendEmail, sendSignInEmail } from "./email-delivery";

const ledger = vi.hoisted(() => ({ present: false, lifted: false, queries: 0 }));
vi.mock("../db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({
      from: () => ({
        where: (predicate: SQL) => ({
          limit: async () => {
            ledger.queries++;
            const query = new MySqlDialect().sqlToQuery(predicate);
            return ledger.present && !(ledger.lifted && query.sql.includes("is null"))
              ? [{ hmac: query.params[0] }]
              : [];
          },
        }),
      }),
    }),
  }),
}));
const email = {
  from: "sender@example.test",
  to: "recipient@example.test",
  subject: "requested link",
  html: "synthetic",
  text: "synthetic",
};
beforeEach(() => {
  ledger.present = false;
  ledger.lifted = false;
  ledger.queries = 0;
  for (const name of [
    "VERCEL",
    "VERCEL_ENV",
    "VERCEL_PROJECT_NAME",
    "VERCEL_PROJECT_PRODUCTION_URL",
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "0");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-link-contract-key");
  vi.stubEnv("SEND_EMAILS", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(["beta", "local"])(
  "actual read-only %s runtime sends/logs/checks nothing even with deliveryEnabled=true",
  async (runtime) => {
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    if (runtime === "local") {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    }
    expect(isReadOnlyBeta()).toBe(true);
    const fetchEmail = vi.fn<typeof fetch>();
    const log = vi.fn();
    const isSuppressed = vi.fn(async () => {
      throw new Error("Must not inspect recipient");
    });
    const options = { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log, isSuppressed };
    await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "disabled" });
    await expect(sendEmail(email, options)).resolves.toEqual({ status: "disabled" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(isSuppressed).not.toHaveBeenCalled();
    expect(ledger.queries).toBe(0);
  },
);
it("explicitly opted-in beta sends a clean requested link but still disables generic mail", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  expect(isReadOnlyBeta()).toBe(true);
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const options = { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log: () => {} };
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "sent" });
  await expect(sendEmail(email, options)).resolves.toEqual({ status: "disabled" });
  expect(fetchEmail).toHaveBeenCalledOnce();
});
it("opted-in beta missing key fails closed even with a permissive callback", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const fetchEmail = vi.fn<typeof fetch>();
  await expect(
    sendSignInEmail(email, {
      apiKey: "synthetic",
      deliveryEnabled: true,
      fetchEmail,
      isSuppressed: async () => false,
    }),
  ).rejects.toThrow("Beta auth requires");
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(ledger.queries).toBe(0);
});
it.each([false, true])(
  "opted-in beta refuses every tombstone, lifted=%s, despite permissive callback",
  async (lifted) => {
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    ledger.present = true;
    ledger.lifted = lifted;
    const fetchEmail = vi.fn<typeof fetch>();
    await expect(
      sendSignInEmail(email, {
        apiKey: "synthetic",
        deliveryEnabled: true,
        fetchEmail,
        isSuppressed: async () => false,
      }),
    ).resolves.toEqual({ status: "erased" });
    expect(fetchEmail).not.toHaveBeenCalled();
  },
);
it("opted-in beta SEND_EMAILS off returns before lookup or preview despite deliveryEnabled=true", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("SEND_EMAILS", "false");
  const fetchEmail = vi.fn<typeof fetch>();
  const log = vi.fn();
  await expect(
    sendSignInEmail(email, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log }),
  ).resolves.toEqual({ status: "disabled" });
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  expect(ledger.queries).toBe(0);
});
it("standard requested link admits a lift, not generic mail; extra predicates may only restrict generic mail", async () => {
  ledger.present = true;
  ledger.lifted = true;
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const options = { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log: () => {} };
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "sent" });
  await expect(sendEmail(email, { ...options, isSuppressed: async () => false })).resolves.toEqual({
    status: "erased",
  });
  expect(fetchEmail).toHaveBeenCalledOnce();
  ledger.present = false;
  await expect(sendEmail(email, { ...options, isSuppressed: async () => true })).resolves.toEqual({
    status: "erased",
  });
  await expect(sendEmail(email, { ...options, isSuppressed: async () => false })).resolves.toEqual({
    status: "sent",
  });
  expect(fetchEmail).toHaveBeenCalledTimes(2);
});
it("standard missing-key allowance exists only at the requested-link boundary", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const options = { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, log: () => {} };
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "sent" });
  await expect(sendEmail(email, { ...options, isSuppressed: async () => false })).resolves.toEqual({
    status: "erased",
  });
  expect(fetchEmail).toHaveBeenCalledOnce();
});
