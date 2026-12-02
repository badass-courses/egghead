import { z } from "zod";
import { type Change, type Row, TOMBSTONE } from "./erasure-cb-model";
import { ERASURE_SENTINEL_EMAIL } from "@egghead/core/erasure-sentinel";
import { queryRows, identifier, type Db } from "./erasure-cb-store";
import { refuse } from "./erasure-cb-evidence";
import { sequence } from "./erasure-cb-sequence";
import type { foreignKeys } from "./erasure-cb-schema";
// Only these fixed SQL statements may stand in for generated defaults. Metadata
// selects a literal allowlist entry; its expression text is never executed.
const timestampDefaults = new Map<string, string>([
  ["CURRENT_TIMESTAMP", "SELECT CURRENT_TIMESTAMP AS value"],
  ...Array.from({ length: 7 }, (_, precision): [string, string] => [
    `CURRENT_TIMESTAMP(${precision})`,
    `SELECT CURRENT_TIMESTAMP(${precision}) AS value`,
  ]),
]);
// Refuse invisible side effects rather than claiming to plan cascading writes.
export function checkCascades(changes: Change[], edges: Awaited<ReturnType<typeof foreignKeys>>) {
  const tables = new Set(changes.map((c) => c.table));
  for (const edge of edges)
    if (
      (tables.has(edge.child) || tables.has(edge.parent)) &&
      [edge.deleteRule, edge.updateRule].some((rule) => rule === "CASCADE" || rule === "SET NULL")
    )
      refuse(`UNREVIEWED_REFERENTIAL_ACTION:${edge.child}:${edge.constraintName}`);
}
export async function checkWriteConstraints(db: Db, changes: Change[], insertSentinel: boolean) {
  const writes = changes
    .filter((change) => change.set !== null)
    .map((change) => ({
      table: change.table,
      key: change.key,
      row: { ...change.before, ...change.set },
      columns: Object.keys(change.set ?? {}),
      insert: false,
    }));
  if (insertSentinel) {
    const row: Row = {
      id: TOMBSTONE,
      email: ERASURE_SENTINEL_EMAIL,
      name: "Erased",
      role: "user",
      fields: "{}",
      createdAt: "1970-01-01 00:00:01",
    };
    writes.push({
      table: "egghead_User",
      key: { id: TOMBSTONE },
      row,
      columns: Object.keys(row),
      insert: true,
    });
  }
  const metadata = await queryRows(
    db,
    "SELECT TABLE_NAME t,COLUMN_NAME c,IS_NULLABLE nullable,COLUMN_DEFAULT defaultValue,EXTRA extra,DATA_TYPE dataType,GENERATION_EXPRESSION generation,CHARACTER_SET_NAME charset,COLLATION_NAME collation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()",
  );
  const indexes = await queryRows(
    db,
    "SELECT TABLE_NAME t,INDEX_NAME name,COLUMN_NAME c,SUB_PART subpart,SEQ_IN_INDEX seq FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND NON_UNIQUE=0 ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX",
  );
  await sequence(writes, async (write) => {
    const defaults = new Map<string, string>();
    for (const column of metadata.filter((c) => c["t"] === write.table)) {
      const name = z.string().parse(column["c"]);
      if (
        write.insert &&
        write.row[name] === undefined &&
        /DEFAULT_GENERATED/.test(z.string().parse(column["extra"]))
      ) {
        const value = column["defaultValue"];
        const sql =
          typeof value === "string" ? timestampDefaults.get(value.toUpperCase()) : undefined;
        if (!sql) refuse(`PLAN_DEFAULT_REQUIRES_REVIEW:${write.table}:${name}`);
        defaults.set(name, sql);
      }
    }
    if (write.insert)
      await sequence(
        metadata.filter(
          (c) =>
            c["t"] === write.table &&
            write.row[z.string().parse(c["c"])] === undefined &&
            c["defaultValue"] !== null,
        ),
        async (column) => {
          const name = z.string().parse(column["c"]);
          const sql = defaults.get(name);
          write.row[name] = sql
            ? ((await queryRows(db, sql))[0]?.["value"] ?? null)
            : (column["defaultValue"] ?? null);
          write.columns.push(name);
        },
      );
    await sequence(
      metadata.filter(
        (c) =>
          c["t"] === write.table &&
          typeof c["generation"] === "string" &&
          c["generation"].length > 0,
      ),
      async (column) => {
        const name = z.string().parse(column["c"]);
        // The sentinel has an empty fields object, so these exact, source-checked
        // projections are NULL. Unknown generated dependencies require review;
        // never execute information_schema expression strings as arbitrary SQL.
        const expression = z
          .string()
          .parse(column["generation"])
          .replaceAll("\\'", "'")
          .replace("_utf8mb4'", "'");
        if (
          !(
            write.insert &&
            write.table === "egghead_User" &&
            write.row["fields"] === "{}" &&
            ["legacyRailsUserId", "legacyContactId"].includes(name) &&
            expression === `json_unquote(json_extract(\`fields\`,'$.${name}'))`
          )
        )
          refuse(`PLAN_GENERATED_WRITE_REQUIRES_REVIEW:${write.table}:${name}`);
        write.row[name] = null;
        write.columns.push(name);
      },
    );
    for (const column of metadata.filter((c) => c["t"] === write.table)) {
      const name = z.string().parse(column["c"]);
      if (!write.insert && !write.columns.includes(name)) continue;
      if (
        column["nullable"] === "NO" &&
        (write.row[name] === null || write.row[name] === undefined) &&
        !(
          write.insert &&
          write.row[name] === undefined &&
          (column["defaultValue"] !== null ||
            /auto_increment|GENERATED/i.test(z.string().parse(column["extra"])))
        )
      )
        refuse(`PLAN_NOT_NULL_CONFLICT:${write.table}:${name}`);
    }
    const names = new Set(
      indexes.filter((i) => i["t"] === write.table).map((i) => z.string().parse(i["name"])),
    );
    await sequence([...names], async (name) => {
      const parts = indexes.filter((i) => i["t"] === write.table && i["name"] === name);
      if (
        !write.insert &&
        !parts.some(
          (p) =>
            write.columns.includes(typeof p["c"] === "string" ? p["c"] : "") || p["c"] === null,
        )
      )
        return;
      if (parts.some((p) => typeof p["c"] !== "string" || p["subpart"] !== null))
        refuse(`PLAN_UNIQUE_INDEX_UNSUPPORTED:${write.table}:${name}`);
      const columns = parts.map((p) => z.string().parse(p["c"]));
      const values = columns.map((c) => write.row[c] ?? null);
      if (values.includes(null)) return; // MySQL UNIQUE allows multiple NULLs.
      const keys = Object.entries(write.key);
      const collision = await queryRows(
        db,
        `SELECT 1 hit FROM ${identifier(write.table)} WHERE ${columns.map((c) => `${identifier(c)} <=> ?`).join(" AND ")} AND NOT (${keys.map(([c]) => `${identifier(c)} <=> ?`).join(" AND ")}) LIMIT 1`,
        [...values, ...keys.map(([, v]) => v)],
      );
      if (collision.length) refuse(`PLAN_UNIQUE_CONFLICT:${write.table}:${name}`);
      // Compare planned final values using the live index columns' collation/type, not JS equality.
      await sequence(
        writes.filter((other) => other !== write && other.table === write.table),
        async (other) => {
          const otherValues = columns.map((c) => other.row[c] ?? null);
          if (otherValues.includes(null)) return;
          const expressions = columns.map((c) => {
            const column = metadata.find((m) => m["t"] === write.table && m["c"] === c);
            const charset = column?.["charset"],
              collation = column?.["collation"];
            if (typeof charset === "string" && typeof collation === "string") {
              identifier(charset);
              identifier(collation);
              return `(CONVERT(? USING ${charset}) COLLATE ${collation} <=> CONVERT(? USING ${charset}) COLLATE ${collation})`;
            }
            return "(? <=> ?)";
          });
          const equal = await queryRows(
            db,
            `SELECT (${expressions.join(" AND ")}) equalValues`,
            values.flatMap((value, i) => [value, otherValues[i] ?? null]),
          );
          if (Number(equal[0]?.["equalValues"]) === 1)
            refuse(`PLAN_UNIQUE_CONFLICT:${write.table}:${name}`);
        },
      );
    });
  });
}
