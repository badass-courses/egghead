import { expect, it } from "vitest";
import { fillGrantMapTransaction } from "../grants/fill-map-transaction";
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
