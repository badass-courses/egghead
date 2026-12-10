import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchGrantEvent, handleGrantRequest, type GrantDependencies } from "../grants/handler";
import type { GrantBoundary } from "../grants/policy";
import { mapInOrder } from "../grants/in-order";
import { MemoryGrantStore } from "../grants/store";
import { catchUpGrantEvents } from "../grants/catch-up";
import { createMysqlGrantStore, type GrantConnection } from "../grants/mysql-store";
import {
  GRANT_SCHEMA_QUERY,
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_TABLES_QUERY,
  GRANT_SCHEMA_TABLES,
} from "../grants/schema";

const now = 1_800_000_000;
const event = {
  id: "evt_sentinel_synthetic",
  created: now,
  type: "customer.subscription.updated",
  data: { object: { id: "sub_synthetic" } },
};
const grant = {
  id: "synthetic_grant",
  sourceId: "7",
  beneficiary: "synthetic_person",
  expiresAt: now + 10,
  deleted: false,
  organizationGrant: false,
  teamBilling: false,
};
function setup(rows: GrantBoundary[] = [grant]) {
  const store = new MemoryGrantStore(
    new Map([["sub_synthetic", ["7"]]]),
    rows,
    new Set(["cus_synthetic"]),
  );
  const deps: GrantDependencies = {
    store,
    erasureSupportKey: "synthetic_secret",
    log: vi.fn(),
    catalogue: { products: ["prod_synthetic"], prices: ["price_synthetic"] },
    stripe: {
      retrieve: async (resource) =>
        resource === "subscriptions"
          ? {
              id: "sub_synthetic",
              customer: "cus_synthetic",
              status: "active",
              current_period_start: now - 10,
              current_period_end: now + 1000,
              latest_invoice: "in_synthetic",
              pause_collection: null,
              items: {
                data: [
                  { quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } },
                ],
              },
            }
          : resource === "invoices"
            ? {
                id: "in_synthetic",
                status: "paid",
                paid: true,
                subscription: "sub_synthetic",
                lines: {
                  data: [
                    {
                      type: "subscription",
                      subscription: "sub_synthetic",
                      period: { start: now - 10, end: now + 1000 },
                    },
                  ],
                },
              }
            : { id: "cus_synthetic", metadata: {} },
      subscriptions: async () => [],
      events: async function* () {
        yield event;
      },
    },
  };
  return { store, deps };
}
function request() {
  const body = JSON.stringify(event);
  const sig = createHmac("sha256", "synthetic_signing").update(`${now}.${body}`).digest("hex");
  return new Request("https://synthetic.invalid", {
    method: "POST",
    body,
    headers: { "stripe-signature": `t=${now},v1=${sig}` },
  });
}
afterEach(() => vi.restoreAllMocks());
describe("erased financial sentinel parks grant delivery", () => {
  it.each([true, false])(
    "commits a typed parked receipt with no access update, even without grants: %s",
    async (hasGrants) => {
      const { store, deps } = setup(hasGrants ? [grant] : []);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await dispatchGrantEvent(event, deps, now * 1000);
      expect(result.status).toBe("complete");
      expect(store.receipts.get(event.id)).toMatchObject({
        eventId: event.id,
        observedAt: now * 1000,
        outcomes: [],
        parked: {
          event: "support_fault",
          name: "erasure_parked_paid_order",
          code: "erasure_parked_paid_order",
          reason: "erasure_sentinel_user",
          customerRef: expect.stringMatching(/^[a-f0-9]{24}$/),
          retryable: false,
        },
      });
      if (hasGrants) expect(store.grants.get(grant.id)?.expiresAt).toBe(grant.expiresAt);
      expect(deps.log).toHaveBeenCalledWith({
        name: "subscription.grants.parked",
        counts: { parked: 1, parked_duplicate: 0 },
      });
      const line = String(error.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toMatchObject({ event: "support_fault", stripeEventId: event.id });
      expect(line).not.toMatch(
        /cus_synthetic|synthetic_secret|synthetic_person|erased@users.invalid/,
      );
    },
  );
  it("intentionally returns explicit parked 2xx only after commit; redelivery remains parked", async () => {
    const { store, deps } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await handleGrantRequest(
      request(),
      "synthetic_signing",
      () => deps,
      now * 1000,
      true,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      received: true,
      status: "parked",
      code: "erasure_parked_paid_order",
      retryable: false,
    });
    const retained = store.receipts.get(event.id);
    const second = await handleGrantRequest(
      request(),
      "synthetic_signing",
      () => deps,
      now * 1000,
      true,
    );
    expect(await second.json()).toMatchObject({ status: "parked", retryable: false });
    expect(store.receipts.size).toBe(1);
    expect(store.receipts.get(event.id)).toBe(retained);
    expect(store.grants.get(grant.id)?.expiresAt).toBe(grant.expiresAt);
  });
  it("refuses a reserved grant beneficiary even without an erased financial mapping", async () => {
    const row = { ...grant, erasureSentinel: true };
    const { deps } = setup([row]);
    const store = new MemoryGrantStore(new Map([["sub_synthetic", ["7"]]]), [row]);
    deps.store = store;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await dispatchGrantEvent(event, deps, now * 1000);
    expect(store.receipts.get(event.id)?.parked?.reason).toBe("erasure_sentinel_user");
    expect(store.grants.get(grant.id)?.expiresAt).toBe(grant.expiresAt);
  });
  it("missing event-time HMAC parks with unavailable reference, never 503 or access", async () => {
    const { store, deps } = setup();
    deps.erasureSupportKey = undefined;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handleGrantRequest(
      request(),
      "synthetic_signing",
      () => deps,
      now * 1000,
      true,
    );
    expect(response.status).toBe(200);
    expect(store.receipts.size).toBe(1);
    expect(store.receipts.get(event.id)?.parked?.customerRef).toBe("unavailable");
    expect(store.grants.get(grant.id)?.expiresAt).toBe(grant.expiresAt);
  });
  it("catch-up records parked ids and continues on fresh and already parked events", async () => {
    const { store, deps } = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const input = {
      mode: "apply" as const,
      approved: true as const,
      configure: () => deps,
      stripe: deps.stripe,
      from: now - 1,
      to: now + 1,
      now: now * 1000,
    };
    await mapInOrder([0, 1], async () => {
      const result = await catchUpGrantEvents(input);
      expect(result.parked).toEqual([event.id]);
    });
    expect(store.receipts.size).toBe(1);
  });
  it("SQL re-delivery retains parking in both the early probe and duplicate-claim race", async () => {
    const parked = {
      event: "support_fault",
      name: "erasure_parked_paid_order",
      code: "erasure_parked_paid_order",
      reason: "erasure_sentinel_user",
      customerRef: "a".repeat(24),
      retryable: false,
    };
    await mapInOrder([false, true], async (race) => {
      const calls: string[] = [];
      let reads = 0;
      const db: GrantConnection = {
        execute: async (sql) => {
          if (sql === GRANT_SCHEMA_QUERY) return [GRANT_SCHEMA_COLUMNS, []];
          if (sql === GRANT_SCHEMA_TABLES_QUERY) return [GRANT_SCHEMA_TABLES, []];
          calls.push(sql);
          if (sql.startsWith("INSERT"))
            throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
          if (sql.startsWith("SELECT r.stripeEventId")) {
            reads++;
            return [
              race && reads === 1
                ? []
                : [{ stripeEventId: event.id, parked: JSON.stringify(parked) }],
              [],
            ];
          }
          return [[], []];
        },
        beginTransaction: async () => {
          calls.push("BEGIN");
        },
        rollback: async () => {
          calls.push("ROLLBACK");
        },
        commit: async () => {
          calls.push("COMMIT");
        },
        end: async () => {
          calls.push("END");
        },
      };
      const store = createMysqlGrantStore(
        "mysql://synthetic:synthetic@localhost/grants_test",
        "synthetic",
        "grants_test",
        async () => db,
      );
      const work = vi.fn(async () => {
        throw new Error("Parked work must never repeat");
      });
      expect(await store.process(event.id, work, async () => {})).toEqual({
        status: "duplicate",
        parked,
      });
      expect(work).not.toHaveBeenCalled();
      expect(calls).not.toContain("COMMIT");
      expect(calls.includes("ROLLBACK")).toBe(race);
      expect(calls.at(-1)).toBe("END");
    });
  });
});
