import { ERASURE_READ_INDEXES } from "@egghead/core/erasure-read-indexes";
import { is, type BuildColumns } from "drizzle-orm";
import {
  index,
  MySqlColumn,
  type MySqlColumnBuilderBase,
  type MySqlTableExtraConfig,
  type MySqlTableFn,
} from "drizzle-orm/mysql-core";
import type { MySqlColumnBuilders } from "drizzle-orm/mysql-core/columns/all";

// App-local ORM adapter. The inventory is shared without coupling core to Drizzle.
// Applying at the table factory also covers app-owned Invite and relation factories.
export function withErasureIndexes(base: MySqlTableFn): MySqlTableFn {
  function table<TName extends string, TColumns extends Record<string, MySqlColumnBuilderBase>>(
    name: TName,
    columns: TColumns | ((columnTypes: MySqlColumnBuilders) => TColumns),
    extraConfig?: (self: BuildColumns<TName, TColumns, "mysql">) => MySqlTableExtraConfig,
  ) {
    const config = (self: BuildColumns<TName, TColumns, "mysql">) => {
      const indexes = Object.fromEntries(
        Object.entries(ERASURE_READ_INDEXES[name] ?? {}).map(([indexName, columnName]) => {
          const column: unknown = Reflect.get(self, columnName);
          if (!is(column, MySqlColumn))
            throw new Error("Erasure index column missing: " + name + "." + columnName);
          return [indexName, index(indexName).on(column)];
        }),
      );
      return { ...extraConfig?.(self), ...indexes };
    };
    return typeof columns === "function"
      ? base(name, columns, config)
      : base(name, columns, config);
  }
  return table;
}
