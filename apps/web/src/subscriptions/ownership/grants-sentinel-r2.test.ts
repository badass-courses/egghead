import { createHmac } from "node:crypto";
import { EGGHEAD_STRIPE_CATALOGUE } from "../shadow/catalogue";
import { POST } from "../../app/api/stripe/subscription-grants/route";
import * as mysqlStore from "../grants/mysql-store";
import * as stripeReaders from "../shadow/stripe-reader";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { erasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
vi.mock("next/server", () => ({ connection: async () => {} }));
import { MemoryGrantStore, grantResolutionReceipt } from "../grants/store";
import { dispatchGrantEvent, type GrantDependencies } from "../grants/handler";
import { catchUpGrantEvents } from "../grants/catch-up";
import { reconcileParkedGrant, runGrantReconcile } from "../grants/reconcile-parked";
import { readImportedGrants } from "../grants/read-snapshot";
import { assertGrantWriterStartup, grantWriterReadiness } from "../grants/readiness";
import * as configuration from "../grants/configuration";
import * as waiver from "../grants/pause-waivers";
import { GET } from "../../app/api/health/grants/route";
import type { ShadowStripeReader } from "../shadow/stripe-reader";

const now = 1800000000;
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
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("reviewed sentinel boundaries", () => {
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
  it("only the first durable parking contributes to the unique event health count", async () => {
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    expect(f.dependencies.log).toHaveBeenNthCalledWith(1, {
      name: "subscription.grants.complete",
      counts: { parked: 1 },
    });
    expect(f.dependencies.log).toHaveBeenNthCalledWith(2, {
      name: "subscription.grants.complete",
      counts: { parked: 0 },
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
  it("snapshot parsing preserves a reserved sentinel row through the actual reader", async () => {
    const end = vi.fn(async () => {});
    const rows = await readImportedGrants(
      "mysql://synthetic:synthetic@aws.connect.psdb.cloud/egghead",
      async () => ({
        execute: async () => [
          [
            {
              id: "grant_synthetic",
              sourceId: "1",
              userId: "erased",
              organizationId: null,
              organizationMembershipId: null,
              expiresAt: new Date(now * 1000),
              deletedAt: null,
              metadata: {},
              membershipId: null,
              membershipUserId: null,
              membershipOrganizationId: null,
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
  });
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
    expect(Object.keys(safe).toSorted()).toEqual(["customerRef", "observedAt", "outcomes"]);
    expect(safe.customerRef).toMatch(/^[a-f0-9]{24}$/);
    for (const outcome of safe.outcomes)
      expect(Object.keys(outcome).toSorted()).toEqual(["after", "before", "reason"]);
    const json = JSON.stringify(safe);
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
describe("required key configuration and health", () => {
  it("startup refuses an enabled writer without the key and never reports it ready", () => {
    expect(() => assertGrantWriterStartup({ EGGHEAD_GRANT_WRITER_ENABLED: "1" })).toThrow(
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
    );
    expect(grantWriterReadiness({ EGGHEAD_GRANT_WRITER_ENABLED: "1" })).toMatchObject({
      ready: false,
      reason: "erasure_support_key_missing",
    });
    expect(() => assertGrantWriterStartup({ EGGHEAD_GRANT_WRITER_ENABLED: "0" })).not.toThrow();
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
    const f = fixture();
    const priceId = EGGHEAD_STRIPE_CATALOGUE.prices[0];
    if (!priceId) throw new Error("Catalogue fixture missing");
    f.subscriptions.set(
      "sub_a",
      sub("a", { items: { data: [{ quantity: 1, price: { id: priceId } }] } }),
    );
    assertGrantWriterStartup({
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
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    const f = fixture();
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    vi.spyOn(f.store, "unresolvedParkedCount").mockRejectedValue(
      new Error("Synthetic missing resolution table"),
    );
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ready: false,
      reason: "grant_store_unavailable",
    });
  });
  it("health route exposes missing readiness and counts unique parked-unresolved events", async () => {
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    expect(await (await GET()).json()).toMatchObject({
      ready: false,
      reason: "erasure_support_key_missing",
    });
    const f = fixture();
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    await dispatchGrantEvent(event("a"), f.dependencies, now * 1000);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
    vi.spyOn(configuration, "grantDependencies").mockReturnValue(f.dependencies);
    expect(await (await GET()).json()).toMatchObject({ ready: true, parkedUnresolved: 1 });
  });
});
