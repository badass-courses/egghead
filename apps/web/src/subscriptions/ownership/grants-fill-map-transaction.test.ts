import { expect, it, vi } from "vitest";
import { fillGrantMapTransaction } from "../grants/fill-map-transaction";
import { GrantMapTransactionError, type GrantMapFailureStage } from "../grants/fill-map-error";
import { planGrantMapping } from "../grants/mapping";
import type { GrantConnection } from "../grants/mysql-store";

it.each([
  { total: 250, batches: [250] },
  { total: 251, batches: [250, 1] },
  { total: 500, batches: [250, 250] },
  { total: 501, batches: [250, 250, 1] },
])(
  "transaction helper serializes $total additions into exact bounded batches",
  async ({ total, batches }) => {
    const rows = Array.from({ length: total }, (_, index) => ({
      sourceId: String(index + 1),
      stripeSubscriptionId: "sub_unit_" + String(index + 1).padStart(4, "0"),
    }));
    const plan = planGrantMapping(
      rows.map((row) => row.sourceId),
      rows,
    );
    const events: string[] = [];
    const sizes: number[] = [];
    const parameters: (string | number | null)[] = [];
    let active = 0;
    let peak = 0;
    const db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback"> = {
      execute: async (sql, values) => {
        if (sql.startsWith("INSERT")) {
          active += 1;
          peak = Math.max(peak, active);
          events.push("INSERT");
          sizes.push(values.length / 2);
          parameters.push(...values);
          expect(values.length).toBeLessThanOrEqual(500);
          expect(sql.match(/\?/g)).toHaveLength(values.length);
          expect(sql).not.toContain("sub_unit_");
          await Promise.resolve();
          active -= 1;
          return [{}, []];
        }
        if (sql.startsWith("SELECT COUNT(*)")) {
          events.push("COUNT");
          return [[{ rowCount: total }], []];
        }
        expect(sql).toBe("SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap");
        return [[], []];
      },
      beginTransaction: async () => {
        events.push("BEGIN");
      },
      commit: async () => {
        events.push("COMMIT");
      },
      rollback: async () => {
        events.push("ROLLBACK");
      },
    };
    expect(await fillGrantMapTransaction(db, plan)).toBe(total);
    expect(sizes).toEqual(batches);
    expect(peak).toBe(1);
    expect(parameters).toEqual(rows.flatMap((row) => [row.stripeSubscriptionId, row.sourceId]));
    expect(events).toEqual(["BEGIN", ...batches.map(() => "INSERT"), "COUNT", "COMMIT"]);
  },
);

const failureStages: GrantMapFailureStage[] = ["begin", "read", "insert", "count", "commit"];
it.each(failureStages)("sanitizes a row-bearing driver failure at %s", async (failureStage) => {
  const stripe = "sub_error_fixture_private";
  const source = "9000000000004242";
  const raw = Object.assign(new Error(stripe + " " + source), {
    code: "ER_DUP_ENTRY",
    errno: 1062,
    sqlMessage: stripe + source,
    sql: stripe + source,
    cause: new Error(stripe + source),
  });
  let rollbacks = 0;
  const db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback"> = {
    beginTransaction: async () => {
      if (failureStage === "begin") throw raw;
    },
    execute: async (sql) => {
      if (sql.startsWith("INSERT")) {
        if (failureStage === "insert") throw raw;
        return [{}, []];
      }
      if (sql.startsWith("SELECT COUNT(*)")) {
        if (failureStage === "count") throw raw;
        return [[{ rowCount: 1 }], []];
      }
      if (failureStage === "read") throw raw;
      return [[], []];
    },
    commit: async () => {
      if (failureStage === "commit") throw raw;
    },
    rollback: async () => {
      rollbacks += 1;
    },
  };
  const plan = planGrantMapping([source], [{ sourceId: source, stripeSubscriptionId: stripe }]);
  const error: unknown = await fillGrantMapTransaction(db, plan).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(GrantMapTransactionError);
  if (!(error instanceof GrantMapTransactionError)) throw new Error("Expected sanitized error");
  expect(error.stage).toBe(failureStage);
  expect(error.batchIndex).toBe(failureStage === "insert" ? 0 : null);
  expect(error.code).toBe("ER_DUP_ENTRY");
  expect(error.errno).toBe(1062);
  expect(rollbacks).toBe(failureStage === "begin" ? 0 : 1);
  expect(error.stack?.split("\n")[0]).toBe(error.name + ": " + error.message);
  for (const rendered of [error.message, JSON.stringify(error), String(error), error.stack ?? ""]) {
    expect(rendered).not.toContain(stripe);
    expect(rendered).not.toContain(source);
  }
  for (const field of ["sqlMessage", "sql", "cause"])
    expect(Object.hasOwn(error, field)).toBe(false);
});

it("sanitizes rollback failure without replacing the original insert stage", async () => {
  const payload = "sub_rollback_private 9000000000004242";
  const raw = Object.assign(new Error(payload), {
    code: "ER_DUP_ENTRY",
    errno: 1062,
    sql: payload,
  });
  const rollbackRaw = Object.assign(new Error(payload), {
    code: "ER_LOCK_WAIT_TIMEOUT",
    errno: 1205,
    cause: raw,
  });
  const db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback"> = {
    beginTransaction: async () => {},
    execute: async (sql) => {
      if (sql.startsWith("INSERT")) throw raw;
      return [[], []];
    },
    commit: async () => {},
    rollback: async () => {
      throw rollbackRaw;
    },
  };
  const error: unknown = await fillGrantMapTransaction(
    db,
    planGrantMapping(["1"], [{ sourceId: "1", stripeSubscriptionId: "sub_fixture" }]),
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(GrantMapTransactionError);
  if (!(error instanceof GrantMapTransactionError)) throw new Error("Expected sanitized error");
  expect(error.stage).toBe("insert");
  expect(error.batchIndex).toBe(0);
  expect(error.code).toBe("ER_DUP_ENTRY");
  expect(error.errno).toBe(1062);
  expect(error.rollback).toEqual({ code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 });
  expect(error.stack?.split("\n")[0]).toBe(error.name + ": " + error.message);
  for (const rendered of [error.message, JSON.stringify(error), String(error), error.stack ?? ""]) {
    for (const value of payload.split(" ")) expect(rendered).not.toContain(value);
  }
});

it("duplicate plan refuses with a typed sanitized plan error before any database call", async () => {
  const stripe = "sub_plan_private_fixture";
  const sources = ["9000000000004242", "9000000000004243"];
  const db: Pick<GrantConnection, "execute" | "beginTransaction" | "commit" | "rollback"> = {
    execute: vi.fn(async () => [[], []]),
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
  };
  const plan = planGrantMapping(
    sources,
    sources.map((sourceId) => ({ sourceId, stripeSubscriptionId: stripe })),
  );
  const error: unknown = await fillGrantMapTransaction(db, plan).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(GrantMapTransactionError);
  if (!(error instanceof GrantMapTransactionError))
    throw new Error("Expected sanitized plan error");
  expect(error.stage).toBe("plan");
  expect(error.batchIndex).toBeNull();
  expect(error.code).toBeUndefined();
  expect(error.errno).toBeUndefined();
  expect(error.rollback).toBeUndefined();
  expect(error.stack?.split("\n")[0]).toBe(error.name + ": " + error.message);
  for (const rendered of [error.message, JSON.stringify(error), String(error), error.stack ?? ""]) {
    for (const value of [stripe, ...sources]) expect(rendered).not.toContain(value);
  }
  expect(db.execute).not.toHaveBeenCalled();
  expect(db.beginTransaction).not.toHaveBeenCalled();
  expect(db.commit).not.toHaveBeenCalled();
  expect(db.rollback).not.toHaveBeenCalled();
});
