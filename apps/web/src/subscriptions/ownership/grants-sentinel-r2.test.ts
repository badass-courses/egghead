import { createHmac } from "node:crypto";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { POST } from "../../app/api/stripe/subscription-grants/route";
import * as mysqlStore from "../grants/mysql-store";
import * as stripeReaders from "../shadow/stripe-reader";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { erasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
vi.mock("next/server", () => ({ connection: async () => {} }));
import { GrantIdentityDrift, MemoryGrantStore, grantResolutionReceipt } from "../grants/store";
import { handleGrantRequest, dispatchGrantEvent, type GrantDependencies } from "../grants/handler";
import { catchUpGrantEvents, grantCatchUpExitCode } from "../grants/catch-up";
import {
  reconcileParkedGrant,
  runGrantReconcile,
  StripeEventExpired,
} from "../grants/reconcile-parked";
import { readImportedGrants } from "../grants/read-snapshot";
import { GrantSchemaMissing } from "../grants/schema";
import {
  runScheduledGrantRecovery,
  recoverConfigurationGrantEvent,
  configurationRecoveryEnabled,
  CONFIG_RECOVERY_RETENTION_SECONDS,
} from "../grants/scheduled-recovery";
import {
  assertGrantWriterConfiguration,
  grantWriterConfigurationReadiness,
} from "../grants/readiness";
import * as configuration from "../grants/configuration";
import * as waiver from "../grants/pause-waivers";
import { GET } from "../../app/api/health/grants/route";
import type { ShadowStripeReader } from "../shadow/stripe-reader";

const now = 1800000000;
const healthRequest = () =>
  new Request("https://synthetic.invalid/api/health/grants", {
    headers: { "x-egghead-grants-health": "synthetic_health_key" },
  });
const catalogue = { products: ["prod_synthetic"], prices: ["price_synthetic"] };
const sub = (label: string, changes: Record<string, unknown> = {}) => ({
  id: `sub_${label}`,
  customer: `cus_${label}`,
  status: "active",
  current_period_start: now - 100,
  current_period_end: now + 1000,
  latest_invoice: `in_${label}`,
  pause_collection: null,
  metadata: {},
  items: { data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }] },
  ...changes,
});
const event = (label: string) => ({
  id: `evt_${label}`,
  created: now,
  type: "customer.subscription.updated",
  data: { object: { id: `sub_${label}` } },
});
function fixture() {
  const erased = new Set(["cus_a"]);
  const subscriptions = new Map<string, unknown>(
    ["a", "b", "c"].map((label) => [`sub_${label}`, sub(label)]),
  );
  const grants = ["a", "b", "c"].map((label, index) => ({
    id: `grant_${label}`,
    sourceId: String(index + 1),
    beneficiary: `user_${label}`,
    expiresAt: now + 10,
    deleted: false,
    organizationGrant: false,
    teamBilling: false,
  }));
  const store = new MemoryGrantStore(
    new Map([
      ["sub_a", ["1"]],
      ["sub_b", ["2"]],
      ["sub_c", ["3"]],
    ]),
    grants,
    erased,
  );
  const stripe: ShadowStripeReader = {
    retrieve: async (resource, id) => {
      if (resource === "subscriptions") return subscriptions.get(id);
      if (resource === "invoices") {
        const label = id.slice(3);
        return {
          id,
          subscription: `sub_${label}`,
          status: "paid",
          paid: true,
          lines: {
            data: [
              {
                type: "subscription",
                subscription: `sub_${label}`,
                period: { start: now - 100, end: now + 1000 },
              },
            ],
          },
        };
      }
      return { id, metadata: {} };
    },
    subscriptions: async () => [...subscriptions.values()],
    events: async function* () {
      yield event("a");
      yield event("b");
      yield event("c");
    },
  };
  const dependencies: GrantDependencies = {
    store,
    stripe,
    catalogue,
    erasureSupportKey: "synthetic_key",
    log: vi.fn(),
  };
  return { erased, subscriptions, store, dependencies, stripe };
}
beforeEach(() => {
  vi.stubEnv("EGGHEAD_GRANT_HEALTH_KEY", "synthetic_health_key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("reviewed sentinel boundaries", () => {
  it("identity-only preview becoming clean under locks rolls back and returns retryable HTTP503", async () => {
    const f = fixture(),
      process = f.store.process.bind(f.store);
    const spy = vi.spyOn(f.store, "process").mockImplementation((id, work, prepare, resolution) =>
      process(
        id,
        work,
        async (read) => {
          await prepare?.(read);
          f.erased.clear();
        },
        resolution,
      ),
    );
    const body = JSON.stringify(event("a")),
      secret = "synthetic";
    const signature = createHmac("sha256", secret)
      .update(now + "." + body)
      .digest("hex");
    const response = await handleGrantRequest(
      new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": "t=" + now + ",v1=" + signature },
      }),
      secret,
      () => f.dependencies,
      now * 1000,
      true,
    );
    expect(response.status).toBe(503);
    expect(f.store.receipts.size).toBe(0);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    spy.mockRestore();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 1000);
  });
  it.each([0, 3 * 86400, 3 * 86400 + 1])(
    "identity drift retries until the bounded event age: %s",
    async (age) => {
      const f = fixture();
      f.erased.clear();
      const original = f.store.process.bind(f.store);
      vi.spyOn(f.store, "process").mockImplementation((id, work, prepare, resolution) =>
        original(
          id,
          (tx) =>
            work({
              ...tx,
              sentinelCustomers: async () => {
                throw new GrantIdentityDrift("cus_a");
              },
            }),
          prepare,
          resolution,
        ),
      );
      const raw = { ...event("a"), created: now - age },
        body = JSON.stringify(raw),
        time = String(now);
      const signature = createHmac("sha256", "synthetic_secret")
        .update(time + "." + body)
        .digest("hex");
      const response = await handleGrantRequest(
        new Request("https://synthetic.invalid", {
          method: "POST",
          body,
          headers: { "stripe-signature": `t=${time},v1=${signature}` },
        }),
        "synthetic_secret",
        () => f.dependencies,
        now * 1000,
        true,
      );
      expect(response.status).toBe(age > 3 * 86400 ? 200 : 503);
      expect(f.store.receipts.size).toBe(age > 3 * 86400 ? 1 : 0);
      if (age > 3 * 86400)
        expect(f.store.receipts.get("evt_a")?.parked?.reason).toBe("identity_drift");
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    },
  );
  it("scheduled recovery restores parked configuration with no operator or manual catch-up", async () => {
    const f = fixture();
    f.erased.clear();
    await dispatchGrantEvent(
      event("a"),
      { ...f.dependencies, erasureSupportKey: undefined },
      now * 1000,
    );
    const original = JSON.stringify(f.store.receipts.get("evt_a"));
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    const env = {
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic_key",
    };
    const recovered = await runScheduledGrantRecovery({
      enabled: () => configurationRecoveryEnabled(env),
      now: (now + 60) * 1000,
      discover: (from, to) => f.store.configurationPending(from, to),
      recover: (eventId, from, to) =>
        recoverConfigurationGrantEvent({
          eventId,
          from,
          to,
          now: (now + 60) * 1000,
          env,
          readEvent: async () => event("a"),
        }),
    });
    expect(recovered).toMatchObject({ status: "complete", examined: 1 });
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 1000);
    expect(await f.store.unresolvedParkedCount()).toBe(0);
    expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
  });
  it("late configuration recovery uses event.created, not its later parked observation", async () => {
    const f = fixture();
    f.erased.clear();
    const created = now - 29 * 86400 - 3600;
    const raw = { ...event("a"), created };
    await dispatchGrantEvent(
      raw,
      { ...f.dependencies, erasureSupportKey: undefined },
      (now - 28 * 86400) * 1000,
    );
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    const env = {
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic_key",
      STRIPE_SHADOW_READ_KEY: "synthetic_reader",
    };
    const request = vi.fn<typeof fetch>(async () => Response.json(raw));
    vi.stubGlobal("fetch", request);
    await runScheduledGrantRecovery({
      enabled: () => true,
      now: now * 1000,
      discover: (from, to) => f.store.configurationPending(from, to),
      recover: (eventId, from, to) =>
        recoverConfigurationGrantEvent({ eventId, from, to, now: now * 1000, env }),
    });
    expect(await f.store.unresolvedParkedCount()).toBe(0);
    expect(request).toHaveBeenCalledWith(
      "https://api.stripe.com/v1/events/evt_a",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        cache: "no-store",
        headers: { "Stripe-Version": "2024-06-20", Authorization: "Bearer synthetic_reader" },
        signal: expect.any(AbortSignal),
      }),
    );
  });
  it.each([
    {},
    { EGGHEAD_GRANT_WRITER_ENABLED: "1" },
    { EGGHEAD_GRANT_WRITER_ENABLED: "true", EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "key" },
  ])("schedule does not open a port while disabled or key missing", async (env) => {
    const discover = vi.fn(),
      recover = vi.fn();
    expect(
      await runScheduledGrantRecovery({
        enabled: () => configurationRecoveryEnabled(env),
        now: now * 1000,
        discover,
        recover,
      }),
    ).toEqual({ status: "disabled" });
    expect(discover).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });
  it("scheduled discovery is retention bounded and later events run after a failed recovery", async () => {
    const discover = vi.fn(async () => ["evt_bad", "evt_good"]),
      recover = vi.fn(async (id) => {
        if (id === "evt_bad") throw new Error("private");
      });
    await expect(
      runScheduledGrantRecovery({ enabled: () => true, now: now * 1000, discover, recover }),
    ).rejects.toThrow("failed events");
    expect(discover).toHaveBeenCalledWith(now - CONFIG_RECOVERY_RETENTION_SECONDS, now);
    expect(recover.mock.calls.map((row) => row[0])).toEqual(["evt_bad", "evt_good"]);
  });
  it("an out-of-window event aborts enumeration instead of consuming later renewals", async () => {
    const f = fixture();
    f.erased.clear();
    let later = false;
    const stripe = {
      events: async function* () {
        yield { ...event("a"), created: now - 1000 };
        later = true;
        yield event("b");
      },
    };
    await expect(
      catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure: () => f.dependencies,
        stripe,
        from: now - 1,
        to: now + 1,
        now: now * 1000,
      }),
    ).rejects.toThrow("outside requested window");
    expect(later).toBe(false);
    expect(f.store.receipts.size).toBe(0);
  });
  it("expired ownership is evaluated before cutover even when reconciliation occurs after the flip", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    f.erased.clear();
    const current = now + 31 * 86400;
    f.subscriptions.set("sub_a", sub("a", { current_period_end: current + 1000 }));
    const retrieve = f.stripe.retrieve.bind(f.stripe);
    f.stripe.retrieve = async (resource, id) =>
      resource === "customers"
        ? {
            id,
            metadata: { egghead_owner: "cb", egghead_owner_timeline: "rails@0;cb@" + (now + 100) },
          }
        : resource === "invoices"
          ? {
              id,
              subscription: "sub_a",
              paid: true,
              status: "paid",
              lines: {
                data: [
                  {
                    type: "subscription",
                    subscription: "sub_a",
                    period: { start: current - 100, end: current + 1000 },
                  },
                ],
              },
            }
          : retrieve(resource, id);
    await reconcileParkedGrant({
      eventId: "evt_a",
      apply: true,
      operator: "desk",
      dependencies: f.dependencies,
      readEvent: async () => {
        throw new StripeEventExpired();
      },
      expiredSubject: { kind: "subscription", id: "sub_a" },
      readSubject: async () => ({ id: "sub_a", customer: "cus_a" }),
      now: current * 1000,
    });
    expect(f.store.resolutions.get("evt_a")?.receipt.evaluation).toMatchObject({
      effect: "applied",
      projectionReason: "rails-owner",
    });
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(current + 1000);
  });

  it("catch-up passes a parked event and applies every later renewal, on rerun too", async () => {
    const f = fixture();
    const input = {
      mode: "apply" as const,
      approved: true as const,
      configure: () => f.dependencies,
      stripe: f.stripe,
      from: now - 1,
      to: now + 1,
      now: now * 1000,
    };
    expect(await catchUpGrantEvents(input)).toMatchObject({ complete: 2, parked: ["evt_a"] });
    expect(f.store.grants.get("grant_b")?.expiresAt).toBe(now + 1000);
    expect(f.store.grants.get("grant_c")?.expiresAt).toBe(now + 1000);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    expect(await catchUpGrantEvents(input)).toMatchObject({ duplicate: 2, parked: ["evt_a"] });
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
  it("automatically recovers configuration parking after key restoration without per-event approval", async () => {
    const f = fixture();
    f.erased.clear();
    const { erasureSupportKey: unused, ...withoutKey } = f.dependencies;
    expect(unused).toBeTruthy();
    const parked = await dispatchGrantEvent(event("a"), withoutKey, now * 1000);
    expect(parked).toMatchObject({
      status: "complete",
      receipt: { parked: { reason: "config_missing_key" } },
    });
    const original = JSON.stringify(f.store.receipts.get("evt_a"));
    const result = await catchUpGrantEvents({
      mode: "apply",
      approved: true,
      configure: () => f.dependencies,
      stripe: f.stripe,
      from: now - 1,
      to: now + 1,
      now: now * 1000 + 1000,
    });
    expect(result.parked).toEqual([]);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 1000);
    expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
    expect(f.store.resolutions.get("evt_a")?.operator).toBe("automatic_config_recovery");
    expect(await f.store.unresolvedParkedCount()).toBe(0);
    vi.mocked(console.error).mockClear();
    expect(await dispatchGrantEvent(event("a"), f.dependencies, now * 1000 + 2000)).toEqual({
      status: "duplicate",
    });
    expect(console.error).not.toHaveBeenCalled();
  });
  it.each([{ raw: { future_shape: true } }, { raw: null }, { raw: "{" }])(
    "index-led recovery works with an unreadable original parked receipt ($raw)",
    async ({ raw }) => {
      const f = fixture();
      f.erased.clear();
      const { erasureSupportKey: omitted, ...noKey } = f.dependencies;
      expect(omitted).toBeTruthy();
      await dispatchGrantEvent(event("a"), noKey, now * 1000);
      const original = f.store.receipts.get("evt_a");
      if (!original) throw new Error("Missing fixture");
      Object.assign(original, { parked: raw });
      const bytes = JSON.stringify(original);
      expect((await f.store.inspectParked("evt_a"))?.parked.reason).toBe("receipt_shape_unknown");
      const result = await catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure: () => f.dependencies,
        stripe: f.stripe,
        from: now - 1,
        to: now + 1,
        now: now * 1000 + 1000,
      });
      expect(result.failures).toEqual([]);
      expect(result.parked).toEqual([]);
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 1000);
      expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(bytes);
      expect((await f.store.parkingHealth()).configMissingKey).toBe(0);
    },
  );
  it.each(["provider", "schema", "malformed"] as const)(
    "a %s event failure does not block the next renewal and the CLI outcome is nonzero",
    async (kind) => {
      const f = fixture();
      f.erased.clear();
      const { erasureSupportKey: omitted, ...noKey } = f.dependencies;
      expect(omitted).toBeTruthy();
      await dispatchGrantEvent(event("a"), noKey, now * 1000);
      const retrieve = f.stripe.retrieve.bind(f.stripe);
      f.stripe.retrieve = async (resource, id) => {
        if (id === "sub_a")
          throw kind === "schema"
            ? new GrantSchemaMissing()
            : new Error("private provider details");
        return retrieve(resource, id);
      };
      if (kind === "malformed")
        f.stripe.events = async function* () {
          yield { ...event("a"), data: {} };
          yield event("b");
          yield event("c");
        };
      const result = await catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure: () => f.dependencies,
        stripe: f.stripe,
        from: now - 1,
        to: now + 1,
        now: now * 1000 + 1000,
      });
      expect(result.failures).toEqual([
        {
          eventId: "evt_a",
          reason: kind === "schema" ? "grant_schema_missing" : "event_processing_failed",
        },
      ]);
      expect(result.complete).toBe(2);
      expect(f.store.grants.get("grant_b")?.expiresAt).toBe(now + 1000);
      expect(grantCatchUpExitCode(result)).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('"stripeEventId":"evt_a"'),
      );
      expect(JSON.stringify(result)).not.toContain("private provider details");
    },
  );
  it("automatic config recovery never resolves a real sentinel or invents a missing grant", async () => {
    const f = fixture();
    const { erasureSupportKey: omitted, ...withoutKey } = f.dependencies;
    expect(omitted).toBeTruthy();
    await dispatchGrantEvent(event("a"), withoutKey, now * 1000);
    const input = {
      mode: "apply" as const,
      approved: true as const,
      configure: () => f.dependencies,
      stripe: f.stripe,
      from: now - 1,
      to: now + 1,
      now: now * 1000 + 1000,
    };
    expect((await catchUpGrantEvents(input)).parked).toEqual(["evt_a"]);
    expect(f.store.resolutions.has("evt_a")).toBe(false);
    f.erased.clear();
    f.store.grants.delete("grant_a");
    expect((await catchUpGrantEvents(input)).parked).toEqual(["evt_a"]);
    expect(f.store.grants.has("grant_a")).toBe(false);
    expect(f.store.resolutions.has("evt_a")).toBe(false);
    expect(await f.store.parkingHealth()).toEqual({ unresolved: 1, configMissingKey: 1 });
  });
  it("an otherwise ordinary writer fixture with no HMAC key at all durably parks without extending access", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const f = fixture();
    f.erased.clear();
    const dependencies: GrantDependencies = {
      store: f.store,
      stripe: f.stripe,
      catalogue,
      log: vi.fn(),
    };
    expect(Object.hasOwn(dependencies, "erasureSupportKey")).toBe(false);
    const result = await dispatchGrantEvent(event("a"), dependencies, now * 1000);
    expect(result).toMatchObject({
      status: "complete",
      receipt: { parked: { customerRef: "unavailable", code: "grant_config_missing_key" } },
    });
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
  it("only the first durable parking contributes to the unique event health count", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    expect(f.dependencies.log).toHaveBeenNthCalledWith(1, {
      name: "subscription.grants.parked",
      counts: { parked: 1, parked_duplicate: 0 },
    });
    expect(f.dependencies.log).toHaveBeenNthCalledWith(2, {
      name: "subscription.grants.parked_duplicate",
      counts: { parked: 0, parked_duplicate: 1 },
    });
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
  it.each([undefined, null])(
    "a subscription without customer %s retains ordinary paid extension behavior",
    async (customer) => {
      const f = fixture();
      f.subscriptions.set("sub_b", sub("b", { customer }));
      const result = await dispatchGrantEvent(event("b"), f.dependencies, now * 1000);
      expect(result.status).toBe("complete");
      expect(f.store.receipts.get("evt_b")?.parked).toBeUndefined();
      expect(f.store.grants.get("grant_b")?.expiresAt).toBe(now + 1000);
    },
  );
  it.each(["not-egghead", "not-rails-owner"])(
    "%s remains an unparked no-op despite sentinel ownership",
    async (reason) => {
      const f = fixture();
      if (reason === "not-egghead")
        f.subscriptions.set(
          "sub_a",
          sub("a", {
            items: { data: [{ quantity: 1, price: { id: "price_other", product: "prod_other" } }] },
          }),
        );
      else {
        const retrieve = f.stripe.retrieve.bind(f.stripe);
        f.stripe.retrieve = (resource, id) =>
          resource === "customers"
            ? Promise.resolve({
                id,
                metadata: {
                  egghead_owner: "cb",
                  egghead_owner_timeline: "cb@0",
                  egghead_owner_generation: "1",
                },
              })
            : retrieve(resource, id);
      }
      await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
      expect(f.store.receipts.get("evt_a")?.projectionReason).toBe(reason);
      expect(f.store.receipts.get("evt_a")?.parked).toBeUndefined();
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    },
  );
  it("an ordinary active charge observation remains a no-op rather than parking", async () => {
    const f = fixture();
    const retrieve = f.stripe.retrieve.bind(f.stripe);
    f.stripe.retrieve = (resource, id) =>
      resource === "charges"
        ? Promise.resolve({ id, invoice: "in_a", customer: "cus_a" })
        : retrieve(resource, id);
    await dispatchGrantEvent(
      { id: "evt_charge", created: now, type: "charge.refunded", data: { object: { id: "ch_a" } } },
      f.dependencies,
      now * 1000,
    );
    expect(f.store.receipts.get("evt_charge")?.parked).toBeUndefined();
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
  });
  it("an ineligible trial remains a no-op rather than parking", async () => {
    const f = fixture();
    f.subscriptions.set("sub_a", sub("a", { status: "trialing" }));
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    expect(f.store.receipts.get("evt_a")?.parked).toBeUndefined();
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
  });
  it("a customer changed between preview and locked read retries without writes", async () => {
    const f = fixture();
    let reads = 0;
    const retrieve = f.stripe.retrieve.bind(f.stripe);
    f.stripe.retrieve = async (resource, id) =>
      resource === "subscriptions" && id === "sub_b"
        ? sub("b", { customer: ++reads === 1 ? "cus_b" : "cus_changed" })
        : retrieve(resource, id);
    await expect(dispatchGrantEvent(event("b"), f.dependencies, now * 1000)).rejects.toThrow(
      "customer identity changed",
    );
    expect(f.store.receipts.size).toBe(0);
    expect(f.store.grants.get("grant_b")?.expiresAt).toBe(now + 10);
  });
  it("the reserved grant uses its own subscription customer in a multi-customer event", async () => {
    const f = fixture();
    f.erased.clear();
    f.store.grants.set("grant_b", {
      ...f.store.grants.get("grant_b"),
      id: "grant_b",
      sourceId: "2",
      beneficiary: "erased",
      expiresAt: now + 10,
      deleted: false,
      organizationGrant: false,
      teamBilling: false,
      erasureSentinel: true,
    });
    await dispatchGrantEvent(
      {
        id: "evt_multi",
        created: now,
        type: "customer.deleted",
        data: { object: { id: "cus_trigger", metadata: {} } },
      },
      f.dependencies,
      now * 1000,
    );
    const expected = await erasureSentinelSupportFault({
      customerId: "cus_b",
      key: "synthetic_key",
    });
    expect(f.store.receipts.get("evt_multi")?.parked?.customerRef).toBe(expected.customerRef);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
  });
  it("a reserved preview never triggers unnecessary paid or lineage reads", async () => {
    const f = fixture();
    f.erased.clear();
    f.store.grants.set("grant_a", {
      id: "grant_a",
      sourceId: "1",
      beneficiary: "erased",
      expiresAt: now + 10,
      deleted: false,
      organizationGrant: false,
      teamBilling: true,
      payerEvidence: "not-owner",
      erasureSentinel: true,
    });
    const retrieve = f.stripe.retrieve.bind(f.stripe);
    f.stripe.retrieve = async (resource, id) => {
      if (resource === "invoices") throw new Error("Unexpected paid read");
      return retrieve(resource, id);
    };
    f.dependencies.readTeamPeriod = vi.fn(async () => {
      throw new Error("Unexpected lineage");
    });
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    expect(f.store.receipts.get("evt_a")?.parked).toBeDefined();
    expect(f.dependencies.readTeamPeriod).not.toHaveBeenCalled();
  });
  it.each(["direct", "membership"])(
    "snapshot parsing flags a sentinel %s beneficiary through the actual reader",
    async (kind) => {
      const end = vi.fn(async () => {});
      const rows = await readImportedGrants(
        "mysql://synthetic:synthetic@aws.connect.psdb.cloud/egghead",
        async () => ({
          execute: async () => [
            [
              {
                id: "grant_synthetic",
                sourceId: "1",
                userId: kind === "direct" ? "erased" : null,
                organizationId: kind === "membership" ? "org_synthetic" : null,
                organizationMembershipId: kind === "membership" ? "member_synthetic" : null,
                expiresAt: new Date(now * 1000),
                deletedAt: null,
                metadata: {},
                membershipId: kind === "membership" ? "member_synthetic" : null,
                membershipUserId: kind === "membership" ? "erased" : null,
                membershipOrganizationId: kind === "membership" ? "org_synthetic" : null,
                membershipFields: null,
              },
            ],
            [],
          ],
          end,
        }),
      );
      expect(rows[0]?.erasureSentinel).toBe(true);
      expect(end).toHaveBeenCalledOnce();
    },
  );
});
describe("append-only parked reconciliation", () => {
  it("defaults to inspect, refuses unrepaired identity, then appends one resolution without changing the parked receipt", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    const original = f.store.receipts.get("evt_a");
    const readEvent = vi.fn(async () => event("a"));
    const input = {
      eventId: "evt_a",
      dependencies: f.dependencies,
      readEvent,
      now: now * 1000 + 1000,
    };
    expect(await reconcileParkedGrant({ ...input, apply: false })).toMatchObject({
      mode: "inspect",
      resolution: null,
    });
    expect(readEvent).not.toHaveBeenCalled();
    await expect(reconcileParkedGrant({ ...input, apply: true, operator: "desk" })).rejects.toThrow(
      "repaired ownership",
    );
    expect(f.store.resolutions.size).toBe(0);
    expect(f.store.receipts.get("evt_a")).toBe(original);
    f.erased.delete("cus_a"); // Separately authorized support repair, simulated only.
    expect(await reconcileParkedGrant({ ...input, apply: true, operator: "desk" })).toMatchObject({
      mode: "resolved",
      resolution: { operator: "desk", resolvedAt: now * 1000 + 1000 },
    });
    expect(f.store.receipts.get("evt_a")).toBe(original);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 1000);
    expect(await f.store.unresolvedParkedCount()).toBe(0);
    expect(await reconcileParkedGrant({ ...input, apply: true, operator: "desk" })).toMatchObject({
      mode: "already_resolved",
    });
    expect(f.store.resolutions.size).toBe(1);
  });
  it("resolution JSON admits only the keyed reference and whitelisted numeric outcome facts, never identity or provider fields", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    const parked = f.store.receipts.get("evt_a")?.parked;
    f.erased.clear();
    const resolved = await dispatchGrantEvent(event("a"), f.dependencies, now * 1000 + 1000, {
      operator: "desk",
    });
    if (resolved.status !== "complete") throw new Error("Expected resolution");
    const enriched = {
      ...resolved.receipt,
      email: "private@example.invalid",
      userId: "synthetic_private_cb_user",
      outcomes: resolved.receipt.outcomes.map((outcome) =>
        Object.assign({}, outcome, {
          userId: "synthetic_private_cb_user",
          email: "private@example.invalid",
          beneficiary: "synthetic_private_cb_user",
        }),
      ),
    };
    const safe = grantResolutionReceipt(enriched, parked);
    expect(f.store.resolutions.get("evt_a")?.receipt).toEqual(safe);
    expect(Object.keys(safe).toSorted()).toEqual([
      "customerRef",
      "evaluation",
      "observedAt",
      "outcome",
      "outcomes",
    ]);
    expect(safe.outcome).toBe("applied");
    expect(safe.evaluation).toEqual({
      source: "event_get",
      effect: "applied",
      projectionReason: "rails-owner",
    });
    expect(safe.customerRef).toMatch(/^[a-f0-9]{24}$/);
    for (const outcome of safe.outcomes)
      expect(Object.keys(outcome).toSorted()).toEqual(["after", "before", "reason"]);
    const expiredSafe = grantResolutionReceipt(enriched, parked, {
      operator: "desk",
      kind: "expired",
      source: "subscription_get",
      subjectRef: "a".repeat(24),
      expectedCustomerId: "cus_sensitive",
    });
    expect(expiredSafe.evaluation).not.toHaveProperty("expectedCustomerId");
    const json = JSON.stringify([safe, expiredSafe]);
    for (const forbidden of [
      "private@example.invalid",
      "synthetic_private_cb_user",
      "sub_a",
      "grant_a",
      "inv_a",
      "evt_a",
      "userId",
      "email",
      "beneficiary",
      "cus_sensitive",
    ])
      expect(json).not.toContain(forbidden);
    expect(() => grantResolutionReceipt(enriched, undefined)).toThrow("opaque");
  });
  it("operator CLI is inspect-only by default and apply uses one exact authenticated Stripe GET", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    const request = vi.fn<typeof fetch>(async () => Response.json(event("a")));
    const env = {
      STRIPE_SHADOW_READ_KEY: "synthetic_read_key",
      GRANT_RECONCILE_APPLY_APPROVED: "1",
    };
    expect(await runGrantReconcile(env, ["--event", "evt_a"], request)).toMatchObject({
      mode: "inspect",
    });
    expect(request).not.toHaveBeenCalled();
    await expect(
      runGrantReconcile(
        { ...env, GRANT_RECONCILE_APPLY_APPROVED: undefined },
        ["--event", "evt_a", "--apply", "--operator", "desk"],
        request,
      ),
    ).rejects.toThrow("approval");
    f.erased.clear();
    expect(
      await runGrantReconcile(env, ["--event", "evt_a", "--apply", "--operator", "desk"], request),
    ).toMatchObject({ mode: "resolved" });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toBe("https://api.stripe.com/v1/events/evt_a");
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { "Stripe-Version": "2024-06-20" },
    });
    expect(request.mock.calls[0]?.[1]?.body).toBeUndefined();
    await expect(
      runGrantReconcile(env, ["--event", "evt_a", "--payload", "local"], request),
    ).rejects.toThrow();
  });
  it("refuses mismatched Stripe event and an absent operator without consuming the parked event", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    await expect(
      reconcileParkedGrant({
        eventId: "evt_a",
        apply: true,
        operator: "desk",
        dependencies: f.dependencies,
        readEvent: async () => event("b"),
      }),
    ).rejects.toThrow("identity mismatch");
    await expect(
      reconcileParkedGrant({
        eventId: "evt_a",
        apply: true,
        dependencies: f.dependencies,
        readEvent: async () => event("a"),
      }),
    ).rejects.toThrow("operator");
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
});
describe("fresh no-op and expired parked resolution", () => {
  it.each(["cb-owner", "status-ineligible"])(
    "closes a freshly proved %s no-op, preserving the original receipt",
    async (kind) => {
      const f = fixture();
      await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
      const original = JSON.stringify(f.store.receipts.get("evt_a"));
      f.erased.clear();
      if (kind === "status-ineligible")
        f.subscriptions.set("sub_a", sub("a", { status: "trialing" }));
      else {
        const retrieve = f.stripe.retrieve.bind(f.stripe);
        f.stripe.retrieve = async (resource, id) =>
          resource === "customers"
            ? { id, metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" } }
            : retrieve(resource, id);
      }
      expect(
        await reconcileParkedGrant({
          eventId: "evt_a",
          apply: true,
          operator: "desk",
          dependencies: f.dependencies,
          readEvent: async () => event("a"),
          now: now * 1000 + 1000,
        }),
      ).toMatchObject({ mode: "resolved" });
      expect(f.store.resolutions.get("evt_a")?.receipt).toMatchObject({
        outcome: "noop",
        evaluation: { source: "event_get", effect: "noop" },
      });
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
      expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
      expect(await f.store.unresolvedParkedCount()).toBe(0);
      const caught = await catchUpGrantEvents({
        mode: "apply",
        approved: true,
        configure: () => f.dependencies,
        stripe: f.stripe,
        from: now - 1,
        to: now + 1,
        now: now * 1000,
      });
      expect(caught.parked).not.toContain("evt_a");
    },
  );
  it("missing existing grant stays parked and emits a keyed grant_missing support fault", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    const original = JSON.stringify(f.store.receipts.get("evt_a"));
    f.erased.clear();
    f.store.grants.delete("grant_a");
    const log = vi.mocked(console.error);
    log.mockClear();
    await expect(
      reconcileParkedGrant({
        eventId: "evt_a",
        apply: true,
        operator: "desk",
        dependencies: f.dependencies,
        readEvent: async () => event("a"),
        now: now * 1000 + 1000,
      }),
    ).rejects.toMatchObject({ code: "grant_missing" });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: "support_fault",
      code: "grant_missing",
      customerRef: expect.stringMatching(/^[a-f0-9]{24}$/),
    });
    expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
    expect(f.store.resolutions.size).toBe(0);
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
  it.each(["subscription", "invoice"] as const)(
    "expired event resolves from exact %s GET and current state, never old paid-through history",
    async (kind) => {
      const f = fixture();
      await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
      const original = JSON.stringify(f.store.receipts.get("evt_a"));
      f.erased.clear();
      const current = now + 31 * 86400;
      f.subscriptions.set(
        "sub_a",
        sub("a", { current_period_start: current - 100, current_period_end: current + 1000 }),
      );
      const retrieve = f.stripe.retrieve.bind(f.stripe);
      f.stripe.retrieve = async (resource, id) =>
        resource === "invoices"
          ? {
              id,
              subscription: "sub_a",
              status: "paid",
              paid: true,
              lines: {
                data: [
                  {
                    type: "subscription",
                    subscription: "sub_a",
                    period: { start: current - 100, end: current + 1000 },
                  },
                ],
              },
            }
          : retrieve(resource, id);
      const id = kind === "subscription" ? "sub_a" : "in_selected";
      const readSubject = vi.fn(async () => ({ id, customer: "cus_a", subscription: "sub_a" }));
      expect(
        await reconcileParkedGrant({
          eventId: "evt_a",
          apply: true,
          operator: "desk",
          dependencies: f.dependencies,
          readEvent: async () => {
            throw new StripeEventExpired();
          },
          expiredSubject: { kind, id },
          readSubject,
          now: current * 1000,
        }),
      ).toMatchObject({ mode: "resolved" });
      expect(readSubject).toHaveBeenCalledWith({ kind, id });
      const receipt = f.store.resolutions.get("evt_a")?.receipt;
      expect(receipt).toMatchObject({
        outcome: "expired",
        evaluation: {
          effect: "applied",
          source: kind === "subscription" ? "subscription_get" : "invoice_get",
          subjectRef: expect.stringMatching(/^[a-f0-9]{24}$/),
        },
      });
      expect(JSON.stringify(receipt)).not.toMatch(/sub_a|in_selected|cus_a|user_a/);
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(current + 1000);
      expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
      expect(await f.store.unresolvedParkedCount()).toBe(0);
    },
  );
  it.each(["wrong-customer", "wrong-id", "unavailable-reference", "subscription-customer-drift"])(
    "expired %s never closes or writes access",
    async (mode) => {
      const f = fixture();
      await dispatchGrantEvent(
        event("a"),
        mode === "unavailable-reference"
          ? { ...f.dependencies, erasureSupportKey: undefined }
          : f.dependencies,
        now * 1000,
      );
      f.erased.clear();
      if (mode === "subscription-customer-drift")
        f.subscriptions.set("sub_a", sub("a", { customer: "cus_b" }));
      const original = JSON.stringify(f.store.receipts.get("evt_a"));
      await expect(
        reconcileParkedGrant({
          eventId: "evt_a",
          apply: true,
          operator: "desk",
          dependencies: f.dependencies,
          readEvent: async () => {
            throw new StripeEventExpired();
          },
          expiredSubject: { kind: "subscription", id: "sub_a" },
          readSubject: async () => ({
            id: mode === "wrong-id" ? "sub_b" : "sub_a",
            customer: mode === "wrong-customer" ? "cus_b" : "cus_a",
          }),
          now: (now + 31 * 86400) * 1000,
        }),
      ).rejects.toThrow();
      expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
      expect(f.store.resolutions.size).toBe(0);
      expect(await f.store.unresolvedParkedCount()).toBe(1);
      expect(JSON.stringify(f.store.receipts.get("evt_a"))).toBe(original);
    },
  );
  it.each(["metadata-conflict", "deleted-customer"])(
    "unresolved %s is never closed as a no-op",
    async (mode) => {
      const f = fixture();
      await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
      f.erased.clear();
      const retrieve = f.stripe.retrieve.bind(f.stripe);
      f.stripe.retrieve = async (resource, id) =>
        resource === "customers"
          ? {
              id,
              ...(mode === "deleted-customer"
                ? { deleted: true, metadata: {} }
                : { metadata: { site: "other" } }),
            }
          : retrieve(resource, id);
      await expect(
        reconcileParkedGrant({
          eventId: "evt_a",
          apply: true,
          operator: "desk",
          dependencies: f.dependencies,
          readEvent: async () => event("a"),
          now: now * 1000 + 1000,
        }),
      ).rejects.toMatchObject({ code: "grant_missing" });
      expect(await f.store.unresolvedParkedCount()).toBe(1);
      expect(f.store.resolutions.size).toBe(0);
    },
  );
  it("expired binding is rechecked after locks even when the changed customer would project as a CB-owned no-op", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    f.erased.clear();
    const retrieve = f.stripe.retrieve.bind(f.stripe);
    let subscriptions = 0;
    f.stripe.retrieve = async (resource, id) => {
      if (resource === "subscriptions") {
        subscriptions++;
        return sub("a", subscriptions > 1 ? { customer: "cus_b" } : {});
      }
      if (resource === "customers" && id === "cus_b")
        return { id, metadata: { egghead_owner: "cb", egghead_owner_timeline: "cb@0" } };
      return retrieve(resource, id);
    };
    await expect(
      reconcileParkedGrant({
        eventId: "evt_a",
        apply: true,
        operator: "desk",
        dependencies: f.dependencies,
        readEvent: async () => {
          throw new StripeEventExpired();
        },
        expiredSubject: { kind: "subscription", id: "sub_a" },
        readSubject: async () => ({ id: "sub_a", customer: "cus_a" }),
        now: now * 1000 + 1000,
      }),
    ).rejects.toThrow("binding");
    expect(subscriptions).toBe(2);
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
    expect(await f.store.unresolvedParkedCount()).toBe(1);
  });
  it("an expired invoice without a subscription target stays parked with grant_missing", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    f.erased.clear();
    await expect(
      reconcileParkedGrant({
        eventId: "evt_a",
        apply: true,
        operator: "desk",
        dependencies: f.dependencies,
        readEvent: async () => {
          throw new StripeEventExpired();
        },
        expiredSubject: { kind: "invoice", id: "in_selected" },
        readSubject: async () => ({ id: "in_selected", customer: "cus_a" }),
        now: now * 1000 + 1000,
      }),
    ).rejects.toMatchObject({ code: "grant_missing" });
    expect(await f.store.unresolvedParkedCount()).toBe(1);
    expect(f.store.resolutions.size).toBe(0);
  });
  it.each([401, 503, 404])(
    "CLI uses a GET-only subject fallback only for event status %s",
    async (status) => {
      const f = fixture();
      await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
      f.erased.clear();
      vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
      const request = vi.fn<typeof fetch>(async (url) =>
        (typeof url === "string" ? url : url instanceof URL ? url.href : url.url).includes(
          "/events/",
        )
          ? new Response(null, { status })
          : Response.json({ id: "sub_a", customer: "cus_a" }),
      );
      const operation = runGrantReconcile(
        { STRIPE_SHADOW_READ_KEY: "synthetic", GRANT_RECONCILE_APPLY_APPROVED: "1" },
        ["--event", "evt_a", "--apply", "--operator", "desk", "--expired-subscription", "sub_a"],
        request,
      );
      if (status === 404) {
        await expect(operation).resolves.toMatchObject({ mode: "resolved" });
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1]?.[0]).toBe("https://api.stripe.com/v1/subscriptions/sub_a");
      } else {
        await expect(operation).rejects.toThrow();
        expect(request).toHaveBeenCalledOnce();
        expect(await f.store.unresolvedParkedCount()).toBe(1);
      }
      for (const call of request.mock.calls) {
        expect(call[1]).toMatchObject({ method: "GET", redirect: "error" });
        expect(call[1]?.body).toBeUndefined();
      }
    },
  );
});
describe("required key configuration and health", () => {
  it("operator configuration refuses a missing key and never reports readiness", () => {
    expect(() => assertGrantWriterConfiguration({ EGGHEAD_GRANT_WRITER_ENABLED: "1" })).toThrow(
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
    );
    expect(grantWriterConfigurationReadiness({ EGGHEAD_GRANT_WRITER_ENABLED: "1" })).toMatchObject({
      ready: false,
      reason: "erasure_support_key_missing",
    });
    expect(() =>
      assertGrantWriterConfiguration({ EGGHEAD_GRANT_WRITER_ENABLED: "0" }),
    ).not.toThrow();
  });
  it("actual configuration wires the named HMAC key, and refuses it missing before creating dependencies", () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
    vi.spyOn(waiver, "requireApprovedPauseWaivers").mockReturnValue({
      manifestSha256: "0".repeat(64),
      hasSubscription: () => false,
      allows: () => false,
    });
    const env = {
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic_wiring",
      VERCEL_ENV: "production",
      GRANT_WRITER_DB_APPROVED: "1",
      GRANT_WRITER_DATABASE_URL: "mysql://synthetic:synthetic@aws.connect.psdb.cloud/egghead",
      GRANT_WRITER_USERNAME: "synthetic",
      GRANT_WRITER_DATABASE_NAME: "egghead",
      STRIPE_SHADOW_READ_KEY: "synthetic",
    };
    expect(configuration.grantDependencies(env).erasureSupportKey).toBe("synthetic_wiring");
    expect(() =>
      configuration.grantDependencies({ ...env, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: undefined }),
    ).toThrow("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
  });
  it("the actual signed POST parks if the key disappears after successful startup", async () => {
    // The route reads the clock itself: give it the fixture's.
    vi.useFakeTimers({ now: now * 1000, toFake: ["Date"] });
    const f = fixture();
    const priceId = EGGHEAD_STRIPE_CATALOGUE.prices[0];
    if (!priceId) throw new Error("Catalogue fixture missing");
    f.subscriptions.set(
      "sub_a",
      sub("a", { items: { data: [{ quantity: 1, price: { id: priceId } }] } }),
    );
    assertGrantWriterConfiguration({
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic_boot_key",
    });
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
    for (const [key, value] of Object.entries({
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      VERCEL_ENV: "production",
      GRANT_WRITER_DB_APPROVED: "1",
      GRANT_WRITER_DATABASE_URL: "mysql://synthetic:synthetic@aws.connect.psdb.cloud/egghead",
      GRANT_WRITER_USERNAME: "synthetic",
      GRANT_WRITER_DATABASE_NAME: "egghead",
      STRIPE_SHADOW_READ_KEY: "synthetic",
      STRIPE_GRANT_WEBHOOK_SECRET: "synthetic_signing",
    }))
      vi.stubEnv(key, value);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    vi.spyOn(waiver, "requireApprovedPauseWaivers").mockReturnValue({
      manifestSha256: "0".repeat(64),
      hasSubscription: () => false,
      allows: () => false,
    });
    vi.spyOn(mysqlStore, "createMysqlGrantStore").mockReturnValue(f.store);
    vi.spyOn(stripeReaders, "createShadowStripeReader").mockReturnValue(f.stripe);
    const body = JSON.stringify(event("a")),
      timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", "synthetic_signing")
      .update(`${timestamp}.${body}`)
      .digest("hex");
    const response = await POST(
      new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": `t=${timestamp},v1=${signature}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "parked" });
    expect(f.store.receipts.get("evt_a")?.parked?.customerRef).toBe("unavailable");
    expect(f.store.grants.get("grant_a")?.expiresAt).toBe(now + 10);
  });
  it("health refuses readiness when resolution storage is absent", async () => {
    vi.stubEnv("GRANT_WRITER_DATABASE_NAME", "synthetic_absent_health");
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    const f = fixture();
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    vi.spyOn(f.store, "parkingHealth").mockRejectedValue(
      new Error("Synthetic missing resolution table"),
    );
    const response = await GET(healthRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ready: false,
      reason: "grant_store_unavailable",
    });
  });
  it("private health details expose readiness and unique parked-unresolved count", async () => {
    vi.stubEnv("GRANT_WRITER_DATABASE_NAME", "synthetic_parked_health");
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    expect(await (await GET(healthRequest())).json()).toMatchObject({
      ready: false,
      reason: "erasure_support_key_missing",
    });
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    expect(await (await GET(healthRequest())).json()).toMatchObject({
      ready: true,
      parkedUnresolved: 1,
    });
  });
});
