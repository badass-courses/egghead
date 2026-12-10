import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createMysqlGrantStore, type GrantConnection } from "../grants/mysql-store";
import { handleGrantRequest } from "../grants/handler";
import {
  GRANT_SCHEMA_QUERY,
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_TABLES_QUERY,
  GRANT_SCHEMA_TABLES,
} from "../grants/schema";

it.each(["{", { reason: "future_shape", customerRef: "private@example.test" }, null])(
  "unknown stored parked shape is acknowledged with a redacted support fault (%s)",
  async (parked) => {
    const time = 1_800_000_000,
      id = "evt_unknown_synthetic";
    const execute = vi.fn<GrantConnection["execute"]>(async (sql) =>
      sql === GRANT_SCHEMA_QUERY
        ? [GRANT_SCHEMA_COLUMNS, []]
        : sql === GRANT_SCHEMA_TABLES_QUERY
          ? [GRANT_SCHEMA_TABLES, []]
          : sql.includes("FROM GrantEventReceipt")
            ? [[{ stripeEventId: id, parked, parkedReason: "erasure_sentinel_user" }], []]
            : [[], []],
    );
    const begin = vi.fn(async () => {});
    const store = createMysqlGrantStore(
      "mysql://synthetic:synthetic@localhost/shape_test",
      "synthetic",
      "shape_test",
      async () => ({
        execute,
        beginTransaction: begin,
        commit: async () => {},
        rollback: async () => {},
        end: async () => {},
      }),
    );
    const retrieve = vi.fn(async () => {
      throw new Error("Must not replay unknown receipt");
    });
    const body = JSON.stringify({
      id,
      created: time,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_synthetic" } },
    });
    const signature = createHmac("sha256", "synthetic_signing")
      .update(`${time}.${body}`)
      .digest("hex");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handleGrantRequest(
        new Request("https://synthetic.invalid", {
          method: "POST",
          body,
          headers: { "stripe-signature": `t=${time},v1=${signature}` },
        }),
        "synthetic_signing",
        () => ({
          store,
          erasureSupportKey: "synthetic_key",
          log: () => {},
          stripe: { retrieve, subscriptions: async () => [], events: async function* () {} },
        }),
        time * 1000,
        true,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "parked",
        code: "receipt_shape_unknown",
        retryable: false,
      });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('"reason":"receipt_shape_unknown"'));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private@example.test");
      expect(retrieve).not.toHaveBeenCalled();
      expect(begin).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  },
);
it("parking health counts only the small parked/resolution join, never receipt JSON", async () => {
  const execute = vi.fn<GrantConnection["execute"]>(async (sql) =>
    sql === GRANT_SCHEMA_QUERY
      ? [GRANT_SCHEMA_COLUMNS, []]
      : sql === GRANT_SCHEMA_TABLES_QUERY
        ? [GRANT_SCHEMA_TABLES, []]
        : [[{ n: 2, configMissingKey: 1 }], []],
  );
  const store = createMysqlGrantStore(
    "mysql://synthetic:synthetic@localhost/shape_test",
    "synthetic",
    "shape_test",
    async () => ({
      execute,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      end: async () => {},
    }),
  );
  expect(await store.parkingHealth()).toEqual({ unresolved: 2, configMissingKey: 1 });
  const sql = execute.mock.calls.find(
    ([statement]) => statement !== GRANT_SCHEMA_QUERY && statement !== GRANT_SCHEMA_TABLES_QUERY,
  )?.[0];
  expect(sql).toContain("FROM GrantEventParked");
  expect(sql).toContain("LEFT JOIN GrantEventResolution");
  expect(sql).not.toMatch(/JSON_EXTRACT|GrantEventReceipt/);
});
