import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from "vitest";
import { renewalDependencies, renewalReadDependencies } from "./runtime";
import { dryRunRenewals } from "./dry-run";
import type { RenewalReadDeps } from "./handler";

const mocks = vi.hoisted(() => {
  const execute = vi.fn<(sql: string, values?: readonly unknown[]) => Promise<unknown>>(
    async () => [[], []],
  );
  const end = vi.fn(async () => undefined);
  const connect = vi.fn<
    (options: unknown) => Promise<{ execute: typeof execute; end: typeof end }>
  >(async () => ({ execute, end }));
  return { execute, end, connect };
});
vi.mock("mysql2/promise", () => ({ default: { createConnection: mocks.connect } }));
vi.mock("./stripe", () => ({ renewalStripeSubscriptions: () => async () => [] }));
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());
const readerUrl = "mysql://reader:synthetic@127.0.0.1:3307/renewal_reader_test";
it("dry-run dependencies expose no sender, journal, raw database or writer/provider configuration", async () => {
  const reads: string[] = [];
  const values: Record<string, string | undefined> = {
    RENEWAL_READER_DATABASE_URL: readerUrl,
    STRIPE_SECRET_TOKEN: "sk_test_synthetic_reader",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-reader-hmac-key",
  };
  const env = new Proxy(values, {
    get(target, name) {
      if (typeof name !== "string" || !Object.hasOwn(target, name))
        throw new Error("Non-reader configuration accessed");
      reads.push(name);
      return target[name];
    },
  });
  const network = vi.fn(async () => {
    throw new Error("Dry constructor must not contact a provider");
  });
  vi.stubGlobal("fetch", network);
  const runtime = await renewalReadDependencies(env);
  try {
    expect(Object.keys(runtime).toSorted()).toEqual(["close", "deps", "running", "suppressed"]);
    expect(Object.keys(runtime.deps).toSorted()).toEqual([
      "recipient",
      "retrieveCustomer",
      "retrieveSubscription",
      "subscriptions",
    ]);
    expectTypeOf<
      Extract<keyof RenewalReadDeps, "send" | "journal" | "db" | "execute" | "enabled" | "log">
    >().toEqualTypeOf<never>();
    expect(reads).toEqual([
      "RENEWAL_READER_DATABASE_URL",
      "STRIPE_SECRET_TOKEN",
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
    ]);
    expect(mocks.connect).toHaveBeenCalledWith(expect.objectContaining({ uri: readerUrl }));
    expect(await dryRunRenewals(runtime.deps, "2026-02-21", runtime.suppressed)).toEqual([]);
    expect(
      await runtime.suppressed({ email: "reader-canary@example.invalid", legacyUserId: null }, 1),
    ).toBe(false);
    expect(mocks.execute.mock.calls[0]).toEqual(["SET SESSION TRANSACTION READ ONLY"]);
    expect(
      mocks.execute.mock.calls.every(([sql]) =>
        /^(SET SESSION TRANSACTION READ ONLY|SELECT )/.test(sql),
      ),
    ).toBe(true);
    expect(network).not.toHaveBeenCalled();
  } finally {
    await runtime.close();
  }
  expect(mocks.end).toHaveBeenCalledTimes(1);
});
it("asks for every plan that can still be paid, whatever its state", async () => {
  const asked: (string | null)[] = [];
  const network = vi.fn(async (input: unknown) => {
    const url = new URL(String(input));
    asked.push(url.searchParams.get("status"));
    expect(url.searchParams.get("expand[]")).toBe("data.customer");
    return Response.json({ data: [{ id: `sub_${asked.at(-1)}` }], has_more: false });
  });
  vi.stubGlobal("fetch", network);
  const runtime = await renewalReadDependencies({
    RENEWAL_READER_DATABASE_URL: readerUrl,
    STRIPE_SECRET_TOKEN: "sk_test_synthetic_reader",
  });
  try {
    expect(await runtime.running()).toHaveLength(6);
  } finally {
    await runtime.close();
  }
  const states = ["active", "incomplete", "past_due", "paused", "trialing", "unpaid"];
  expect(asked.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(states);
});
it("the dry run asks about the plan's owner, not only their address", async () => {
  const runtime = await renewalReadDependencies({
    RENEWAL_READER_DATABASE_URL: readerUrl,
    STRIPE_SECRET_TOKEN: "sk_test_synthetic_reader",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-reader-hmac-key",
  });
  const lifted = {
    liftedAt: new Date(300_000),
    railsReturnedAt: new Date(100_000),
    railsReturnedUserId: "20",
    reErasedAt: null,
  };
  const suppressed = (legacyUserId: string | null) => {
    mocks.execute.mockResolvedValueOnce([[lifted], []]);
    return runtime.suppressed({ email: "owner@example.invalid", legacyUserId }, 200);
  };
  try {
    expect(await suppressed("20")).toBe(false);
    expect(await suppressed("21")).toBe(true);
    expect(await suppressed(null)).toBe(true);
  } finally {
    await runtime.close();
  }
});
it("refuses a reader session that cannot become read-only and closes it", async () => {
  mocks.execute.mockRejectedValueOnce(new Error("Read-only session refused"));
  await expect(
    renewalReadDependencies({
      RENEWAL_READER_DATABASE_URL: readerUrl,
      STRIPE_SECRET_TOKEN: "sk_test_synthetic_reader",
    }),
  ).rejects.toThrow("Read-only session refused");
  expect(mocks.end).toHaveBeenCalledTimes(1);
});
it("does not fall back to writer configuration when reader configuration is missing", async () => {
  await expect(
    renewalReadDependencies({
      RENEWAL_DATABASE_URL: "must-not-use-writer",
      POSTMARK_API_KEY: "must-not-use-provider",
      STRIPE_SECRET_TOKEN: "sk_test_synthetic_reader",
    }),
  ).rejects.toThrow("Renewal read configuration missing");
  expect(mocks.connect).not.toHaveBeenCalled();
});
it("obsolete boolean invocations refuse before obtaining any writer capability", async () => {
  const legacy: unknown = Reflect.apply(renewalDependencies, undefined, [{}, true]);
  await expect(legacy).rejects.toThrow("Use the read-only renewal constructor");
  expect(mocks.connect).not.toHaveBeenCalled();
});
const sender = {
  RENEWAL_DATABASE_URL: readerUrl,
  STRIPE_SECRET_TOKEN: "sk_test_synthetic_writer",
  POSTMARK_API_KEY: "synthetic-postmark-key",
  EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-suppression-key-0123456789",
};
it.each([
  ["a missing key", undefined],
  ["a key cut short", "synthetic-suppression-key"],
  ["a key with a space after it", `${sender.EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY} `],
])("refuses to send with %s for the block list, before any connection", async (_case, key) => {
  await expect(
    renewalDependencies({ ...sender, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key }),
  ).rejects.toThrow("Renewal delivery configuration missing");
  expect(mocks.connect).not.toHaveBeenCalled();
});
it("the check before the claim only passes when the block list gave an answer", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  const { deps, close } = await renewalDependencies(sender);
  const owner = {
    userId: "owner",
    legacyUserId: "20",
    email: "owner@example.invalid",
    firstName: null,
  };
  const candidate = {
    subscriptionId: "sub_synthetic",
    customerId: "cus_synthetic",
    created: 200,
    periodEnd: 300,
  };
  const blocked = {
    liftedAt: null,
    railsReturnedAt: null,
    railsReturnedUserId: null,
    reErasedAt: null,
  };
  try {
    mocks.execute.mockClear();
    // Nobody by that address, or a blocked one: both are answers. The transport acts on them.
    await expect(deps.confirmBlockListReadable(owner, candidate)).resolves.toBeUndefined();
    mocks.execute.mockResolvedValueOnce([[blocked], []]);
    await expect(deps.confirmBlockListReadable(owner, candidate)).resolves.toBeUndefined();
    mocks.execute.mockRejectedValueOnce(new Error("private database details"));
    await expect(deps.confirmBlockListReadable(owner, candidate)).rejects.toThrow(
      /^Renewal suppression lookup unavailable$/,
    );
    // A plan that starts later than our clock says it is: no answer either.
    await expect(
      deps.confirmBlockListReadable(owner, { ...candidate, created: 99_999_999_999 }),
    ).rejects.toThrow("Renewal suppression lookup unavailable");
    expect(mocks.execute).toHaveBeenCalledTimes(3);
    const hmac = await suppressionHmac(owner.email, sender.EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY);
    for (const [sql, values] of mocks.execute.mock.calls) {
      expect(sql).toContain("FROM egghead_ErasureSuppression");
      expect(values).toEqual([hmac]);
    }
    expect(network).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});
