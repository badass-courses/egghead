import { readFileSync } from "node:fs";
import { ERASURE_READ_INDEXES } from "@egghead/core/erasure-read-indexes";
import { getTableName, is } from "drizzle-orm";
import { getTableConfig, MySqlColumn, MySqlTable, mysqlTableCreator, varchar, index } from "drizzle-orm/mysql-core";
import { expect, it, vi } from "vitest";
import { withErasureIndexes as builderIndexes } from "../../src/db/erasure-indexes";
import { withErasureIndexes as webIndexes } from "../../../web/src/db/erasure-indexes";

it("both owned Drizzle schema entrypoints declare exactly the thirteen approved erasure indexes", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  try {
    const schemas = [await import("../../src/db/schema"), await import("../../../web/src/db/schema")];
    const expected = Object.entries(ERASURE_READ_INDEXES).flatMap(([table, indexes]) =>
      Object.entries(indexes).map(([name, column]) => `egghead_${table}.${name}:${column}`),
    ).toSorted();
    expect(expected).toHaveLength(13);
    for (const schema of schemas) {
      const actual = Object.values(schema).flatMap((table) => {
        if (!is(table, MySqlTable)) return [];
        return getTableConfig(table).indexes.filter((entry) => entry.config.name.startsWith("erasure_")).map((entry) => {
          const columns = entry.config.columns.map((column) => {
            if (!is(column, MySqlColumn)) throw new Error("Full-column index required");
            return column.name;
          });
          return `${getTableName(table)}.${entry.config.name}:${columns.join(",")}`;
        });
      }).toSorted();
      expect(actual).toEqual(expected);
    }
    const sql = readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8");
    const deploy = readFileSync(new URL("../../../../scripts/sql/erasure-read-indexes.sql", import.meta.url), "utf8");
    // The operator live capture stays honest until the reviewed deploy happens.
    expect([...sql.matchAll(/KEY `erasure_[^`]+`/g)]).toHaveLength(0);
    expect([...deploy.matchAll(/ADD INDEX erasure_/g)]).toHaveLength(13);
    expect(deploy).not.toMatch(/DROP|DELETE|UPDATE|INSERT|IF NOT EXISTS/i);
    for (const [table, indexes] of Object.entries(ERASURE_READ_INDEXES)) {
      const block = sql.split(`CREATE TABLE \`egghead_${table}\``)[1]?.split(";")[0];
      for (const [name, column] of Object.entries(indexes)) {
        expect(block).toContain(`\`${column}\``);
        expect(deploy).toContain(`ADD INDEX ${name} (${column})`);
      }
    }
  } finally { vi.unstubAllEnvs(); }
});

for (const [name, wrap] of [["builder", builderIndexes], ["web", webIndexes]] as const) {
  it(`${name} preserves existing constraints and rejects missing upstream index columns`, () => {
    const table = wrap(mysqlTableCreator((value) => `egghead_${value}`));
    const entitlement = table("Entitlement", {
      id: varchar("id", { length: 191 }).primaryKey(),
      organizationMembershipId: varchar("organizationMembershipId", { length: 191 }),
    }, (columns) => ({ original: index("original").on(columns.id) }));
    expect(getTableConfig(entitlement).indexes.map((entry) => entry.config.name).toSorted()).toEqual(["erasure_membership_idx", "original"]);
    expect(() => getTableConfig(table("Entitlement", { id: varchar("id", { length: 191 }).primaryKey() }))).toThrow("Erasure index column missing");
  });
}
