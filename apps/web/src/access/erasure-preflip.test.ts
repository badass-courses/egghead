import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { NonRetriableError } from "inngest";
import type { SQL } from "drizzle-orm";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { runtimeSuppressionCheck } from "./erasure-suppression";
import { sendEmail, sendSignInEmail } from "../coursebuilder/email-delivery";
import { identifyCustomerIo } from "../coursebuilder/customer-io";

const storage = vi.hoisted(() => ({
  rows: new Map<string, { liftedAt: Date | null }>(),
  fail: false,
  queries: 0,
}));
vi.mock("../db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({
      from: () => {
        return Object.assign(
          Promise.resolve(
            [...storage.rows].map(([hmac, row]) => ({ hmac, liftedAt: row.liftedAt })),
          ),
          {
            where: (predicate: SQL) => ({
              limit: async () => {
                storage.queries++;
                if (storage.fail) throw new Error("Synthetic storage unavailable");
                const query = new MySqlDialect().sqlToQuery(predicate);
                const hmac = query.params[0];
                if (typeof hmac !== "string") throw new Error("Expected keyed lookup");
                const row = storage.rows.get(hmac);
                return row && (!query.sql.includes("is null") || row.liftedAt === null)
                  ? [{ hmac }]
                  : [];
              },
            }),
          },
        );
      },
    }),
  }),
}));
const EMAIL = "returning@example.test";
const KEY = "synthetic-preflip-key";
const email = {
  from: "sender@example.test",
  to: EMAIL,
  subject: "synthetic",
  text: "synthetic",
  html: "synthetic",
};
beforeEach(async () => {
  storage.rows.clear();
  storage.fail = false;
  storage.queries = 0;
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", KEY);
  await Promise.resolve();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("actual local web checkout/webhook entries retry a missing key before any creation work", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("DATABASE_URL", "mysql://synthetic:synthetic@127.0.0.1:3307/erasure_guard_test");
  const alarm = vi.spyOn(console, "error").mockImplementation(() => {});
  const { stripeSubscriptionCheckoutSessionComplete } =
    await import("../inngest/stripe-subscription");
  const { stripeWorkshopLocalPurchase } = await import("../inngest/stripe-workshop-local");
  await Promise.all(
    [stripeSubscriptionCheckoutSessionComplete, stripeWorkshopLocalPurchase].map(
      async (workflow) => {
        const fn: unknown = Reflect.get(workflow, "fn");
        if (typeof fn !== "function") throw new Error("Missing real workflow handler");
        const failure: unknown = await Promise.resolve()
          .then(() => Reflect.apply(fn, undefined, [{}]))
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(NonRetriableError);
        expect(failure).toMatchObject({ message: "erasure_paid_order_configuration_missing" });
      },
    ),
  );
  expect(alarm).toHaveBeenCalledTimes(2);
  expect(storage.queries).toBe(0);
});
it.each(["production", "beta"])(
  "local workshop rejects %s before consulting the missing-key gate",
  async (runtime) => {
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const alarm = vi.spyOn(console, "error").mockImplementation(() => {});
    const { stripeWorkshopLocalPurchase } = await import("../inngest/stripe-workshop-local");
    const handler: unknown = Reflect.get(stripeWorkshopLocalPurchase, "fn");
    if (typeof handler !== "function") throw new Error("Missing real workshop handler");
    await expect(
      Promise.resolve().then(() => Reflect.apply(handler, undefined, [{}])),
    ).rejects.toThrow("Local Workshop test purchases only");
    expect(alarm).not.toHaveBeenCalled();
    expect(storage.queries).toBe(0);
  },
);

it("runtime import snapshot carries the lift epoch into each original source record check", async () => {
  const liftedAt = new Date("2026-11-01T00:00:00Z");
  storage.rows.set(await suppressionHmac(EMAIL, KEY), { liftedAt });
  const check = runtimeSuppressionCheck("import");
  expect(await check(EMAIL, "2026-10-31T23:59:59Z")).toBe(true);
  expect(await check(EMAIL, liftedAt)).toBe(true);
  expect(await check(EMAIL)).toBe(true);
  expect(await check(EMAIL, "2026-11-01T00:00:01Z")).toBe(false);
});

it.each(["production", "beta"])(
  "actual web startup alarms without crashing when the key is missing in %s",
  async (runtime) => {
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const alarm = vi.spyOn(console, "error").mockImplementation(() => {});
    const { register } = await import("../instrumentation");
    expect(register()).toBeUndefined();
    expect(alarm).toHaveBeenCalledExactlyOnceWith(
      "erasure_suppression_key_missing: startup_alarm count=1",
    );
  },
);
it.each([null, new Date("2026-11-01")])(
  "marketing/identify/import still refuse a tombstone whose lift is %s",
  async (liftedAt) => {
    storage.rows.set(await suppressionHmac(EMAIL, KEY), { liftedAt });
    const fetchEmail = vi.fn<typeof fetch>();
    const identify = vi.fn(async () => "not-called");
    await expect(
      sendEmail(email, {
        apiKey: "synthetic",
        deliveryEnabled: true,
        fetchEmail,
        isSuppressed: async () => false,
        log: () => {},
      }),
    ).resolves.toEqual({ status: "erased" });
    await expect(identifyCustomerIo({ email: EMAIL, identify })).resolves.toEqual({
      status: "erased",
    });
    await expect(runtimeSuppressionCheck("import")(EMAIL)).resolves.toBe(true);
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
  },
);
it("requested sign-in links still work after a lift but generic mail and identify do not", async () => {
  storage.rows.set(await suppressionHmac(EMAIL, KEY), { liftedAt: new Date("2026-11-01") });
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  await expect(
    sendSignInEmail(email, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail }),
  ).resolves.toEqual({ status: "sent" });
  expect(fetchEmail).toHaveBeenCalledOnce();
  await expect(runtimeSuppressionCheck("marketing")(EMAIL)).resolves.toBe(true);
});
it("missing key blocks non-transactional delivery and identify before lookup, with counted PII-free warnings", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetchEmail = vi.fn<typeof fetch>();
  const identify = vi.fn(async () => "not-called");
  await expect(
    sendEmail(email, {
      apiKey: "synthetic",
      deliveryEnabled: true,
      fetchEmail,
      isSuppressed: async () => false,
      log: () => {},
    }),
  ).resolves.toEqual({ status: "erased" });
  await expect(identifyCustomerIo({ email: EMAIL, identify })).resolves.toEqual({
    status: "erased",
  });
  expect(fetchEmail).not.toHaveBeenCalled();
  expect(identify).not.toHaveBeenCalled();
  expect(storage.queries).toBe(0);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls.flat()).toEqual(
    Array(2).fill("erasure_suppression_key_missing: non_transactional_refused count=1"),
  );
});
it("missing-key compatibility is restricted to requested links, not generic sends", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  await expect(
    sendSignInEmail(email, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail }),
  ).resolves.toEqual({ status: "sent" });
  expect(fetchEmail).toHaveBeenCalledOnce();
});
it("only import picks the bulk snapshot; requested links re-read a later lift", async () => {
  const hmac = await suppressionHmac(EMAIL, KEY);
  storage.rows.set(hmac, { liftedAt: null });
  const importCheck = runtimeSuppressionCheck("import");
  await expect(importCheck(EMAIL)).resolves.toBe(true);
  expect(storage.queries).toBe(0); // no keyed WHERE in the import snapshot branch
  await expect(runtimeSuppressionCheck("send")(EMAIL)).resolves.toBe(true);
  storage.rows.set(hmac, { liftedAt: new Date("2026-11-01") });
  const fetchEmail = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  await expect(
    sendSignInEmail(email, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail }),
  ).resolves.toEqual({ status: "sent" });
  await expect(importCheck(EMAIL)).resolves.toBe(true);
  await expect(runtimeSuppressionCheck("marketing")(EMAIL)).resolves.toBe(true);
  expect(fetchEmail).toHaveBeenCalledOnce();
  expect(storage.queries).toBe(3); // requested before/after lift + marketing, not a send snapshot
});
it("clean recipients pass the marketing/identify seam without invoking any real provider", async () => {
  const identify = vi.fn(async () => "synthetic-result");
  await expect(identifyCustomerIo({ email: EMAIL, identify })).resolves.toEqual({
    status: "identified",
    result: "synthetic-result",
  });
  expect(identify).toHaveBeenCalledOnce();
});
it("lookup outage never runs an outbound callback", async () => {
  storage.fail = true;
  const identify = vi.fn(async () => "not-called");
  await expect(identifyCustomerIo({ email: EMAIL, identify })).rejects.toThrow(
    "Synthetic storage unavailable",
  );
  await expect(
    sendEmail(email, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail: vi.fn() }),
  ).rejects.toThrow("Synthetic storage unavailable");
  expect(identify).not.toHaveBeenCalled();
});
