import { readFileSync } from "node:fs";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { MySqlTable } from "drizzle-orm/mysql-core";
import { getCourseBuilderSchema } from "@coursebuilder/adapter-drizzle/mysql";
import { expect, it, vi } from "vitest";

function snapshotColumns(sql: string) {
  const tables = new Map<string, Set<string>>();
  for (const match of sql.matchAll(/CREATE TABLE `([^`]+)` \(([\s\S]*?)\n\)[^;]*;/g)) {
    const name = match[1];
    const definition = match[2];
    if (!name || !definition) throw new Error("Invalid schema snapshot");
    if (name.startsWith("_vt_")) continue;
    tables.set(
      name,
      new Set([...definition.matchAll(/^\s+`([^`]+)`\s/gm)].map((column) => column[1] ?? "")),
    );
  }
  if (tables.size === 0) throw new Error("No CREATE TABLE definitions in schema snapshot");
  return tables;
}

// Reviewed DDL not yet applied in production. Code reading these tables must
// tolerate their absence (native signup routes to Rails on MySQL error 1146).
// An entry must match its migration's columns exactly and be absent from the
// snapshot: once the DDL is applied and the snapshot refreshed, delete it.
const PENDING_REVIEWED_DDL: Record<string, string> = {
  egghead_NativeSignupIntent: "../../../web/src/signup/migrations/0002-native-signup-intent.sql",
};
const INDEX_WORDS = new Set(["PRIMARY", "UNIQUE", "KEY", "INDEX", "CONSTRAINT", "FOREIGN"]);

function migrationColumns(sql: string, table: string) {
  const start = sql.search(new RegExp(`CREATE TABLE \`?${table}\`? \\(`));
  const end = start < 0 ? -1 : sql.indexOf("\n);", start);
  if (start < 0 || end < 0) throw new Error(`No CREATE TABLE ${table} in its pending DDL`);
  const body = sql.slice(sql.indexOf("(", start) + 1, end);
  return new Set(
    [...body.matchAll(/^\s+`?([A-Za-z][A-Za-z0-9_]*)`?\s/gm)]
      .map((column) => column[1] ?? "")
      .filter((name) => !INDEX_WORDS.has(name)),
  );
}

it("all builder, web and adapter schema columns exist in the committed live-schema snapshot", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  try {
    const schema = await import("../../src/db/schema");
    const web = await import("../../../web/src/db/schema");
    const { mysqlTable } = await import("../../src/db/mysql-table");
    const adapter = getCourseBuilderSchema(mysqlTable);
    const sql = readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8");
    expect(sql).not.toMatch(/INSERT\s+INTO|REPLACE\s+INTO|AUTO_INCREMENT=\d/i);
    const live = snapshotColumns(sql);
    const pending = new Map<string, Set<string>>();
    for (const [table, path] of Object.entries(PENDING_REVIEWED_DDL)) {
      expect(live.has(table), `${table} is deployed: remove its pending-DDL entry`).toBe(false);
      pending.set(
        table,
        migrationColumns(readFileSync(new URL(path, import.meta.url), "utf8"), table),
      );
    }
    const missing = new Set<string>();
    let checked = 0;
    for (const table of [
      ...Object.values(schema),
      ...Object.values(web),
      ...Object.values(adapter),
    ]) {
      if (!is(table, MySqlTable)) continue;
      const name = getTableName(table);
      if (name.startsWith("_vt_")) continue;
      checked++;
      const columns = live.get(name) ?? pending.get(name);
      const names = Object.values(getTableColumns(table)).map((column) => column.name);
      for (const column of names) {
        if (!columns?.has(column)) missing.add(`${name}.${column}`);
      }
      // Pending DDL must be exactly what the code reads: no extra columns either.
      if (!live.has(name) && pending.has(name))
        expect([...(pending.get(name) ?? [])].toSorted(), `${name} pending DDL`).toEqual(
          names.toSorted(),
        );
    }
    expect(checked).toBeGreaterThan(30);
    const gaps = [...missing].toSorted();
    expect(gaps, `Missing deployed schema columns:\n${gaps.join("\n")}`).toEqual([]);
    // Pin the incident columns even if a future adapter accidentally drops them.
    for (const column of [
      "token",
      "userId",
      "createdAt",
      "organizationMembershipId",
      "scope",
      "expiresAt",
      "revokedAt",
    ]) {
      expect(live.get("egghead_DeviceAccessToken")?.has(column)).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("the snapshot parser fails closed and distinguishes missing columns", () => {
  expect(() => snapshotColumns("SELECT 1")).toThrow();
  const parsed = snapshotColumns("CREATE TABLE `sample` (\n  `id` varchar(191)\n);");
  expect(parsed.get("sample")?.has("expiresAt")).toBe(false);
  const withInternal = snapshotColumns(
    "CREATE TABLE `_vt_internal` (\n  `id` int\n);\nCREATE TABLE `sample` (\n  `id` int\n);",
  );
  expect([...withInternal.keys()]).toEqual(["sample"]);
});
