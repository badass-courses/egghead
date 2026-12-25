import { readFileSync } from "node:fs";
import { getTableColumns, getTableName, is, SQL } from "drizzle-orm";
import { getTableConfig, MySqlDialect, MySqlTable } from "drizzle-orm/mysql-core";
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
  egghead_PaymentResolution: "../../../web/src/signup/migrations/0003-payment-resolution.sql",
  egghead_MemberEmailChange: "../../../web/src/signup/migrations/0004-member-email-change.sql",
};
const INDEX_WORDS = new Set(["PRIMARY", "UNIQUE", "KEY", "INDEX", "CONSTRAINT", "FOREIGN"]);

/** What both sides can state about a table: per column its type, nullability
 * and default, then the primary key and every index with its columns and
 * uniqueness. Character sets and collations are left out: Drizzle cannot
 * express them, and the reviewed DDL is the authority for them.
 */
type TableSpec = { columns: Record<string, string>; keys: string[] };

const normalizeDefault = (value: string) =>
  value.trim().replace(/^'(.*)'$/, "$1").toLowerCase();

/** A literal default is JSON-quoted; "nodefault" is bare, so no literal
 * (not even 'none' or 'nodefault') can read as a missing default.
 */
const defaultSpec = (value: string | undefined) =>
  value === undefined ? "nodefault" : `default:${JSON.stringify(normalizeDefault(value))}`;
const columnSpec = (type: string, notNull: boolean, fallback: string | undefined) =>
  `${type} ${notNull ? "not null" : "null"} ${defaultSpec(fallback)}`;

function migrationSpec(sql: string, table: string): TableSpec {
  const start = sql.search(new RegExp(`CREATE TABLE \`?${table}\`? \\(`));
  const end = start < 0 ? -1 : sql.indexOf("\n);", start);
  if (start < 0 || end < 0) throw new Error(`No CREATE TABLE ${table} in its pending DDL`);
  const body = sql.slice(sql.indexOf("(", start) + 1, end);
  const columns: Record<string, string> = {};
  const keys: string[] = [];
  for (const raw of body.split(/,\s*\n/)) {
    const line = raw.trim().replace(/,$/, "");
    if (!line) continue;
    const key = /^(PRIMARY KEY|UNIQUE KEY\s+`?(\w+)`?|KEY\s+`?(\w+)`?)\s*\(([^)]+)\)$/i.exec(line);
    if (key) {
      const cols = (key[4] ?? "").split(",").map((c) => c.trim().replaceAll("`", ""));
      if (/^PRIMARY/i.test(line)) keys.push(`primary(${cols.join(",")})`);
      else if (/^UNIQUE/i.test(line)) keys.push(`unique ${key[2]}(${cols.join(",")})`);
      else keys.push(`index ${key[3]}(${cols.join(",")})`);
      continue;
    }
    const column = /^`?([A-Za-z][A-Za-z0-9_]*)`?\s+(.*)$/.exec(line);
    const name = column?.[1];
    if (!name || INDEX_WORDS.has(name.toUpperCase())) throw new Error(`Unparsed DDL line: ${line}`);
    let rest = ` ${column?.[2] ?? ""} `;
    const take = (pattern: RegExp) => {
      const found = pattern.exec(rest);
      if (found) rest = rest.replace(pattern, " ");
      return found;
    };
    const type = take(/^\s*([a-z]+(?:\([^)]*\))?(?:\s+unsigned)?)\s/i)?.[1]?.toLowerCase();
    if (!type) throw new Error(`Unparsed DDL type: ${line}`);
    take(/\sCHARACTER SET\s+\w+\s/i);
    take(/\sCOLLATE\s+\w+\s/i);
    const notNull = Boolean(take(/\sNOT NULL\s/i));
    if (!notNull) take(/\sNULL\s/i);
    const fallback = take(/\sDEFAULT\s+('[^']*'|\S+?\([^)]*\)|\S+)\s/i)?.[1];
    // Inline keys (Sol r2 d3): MySQL names an inline UNIQUE after the column,
    // so inline uniques compare by column only, on both sides.
    if (take(/\sPRIMARY KEY\s/i)) keys.push(`primary(${name})`);
    if (take(/\sUNIQUE(?:\s+KEY)?\s/i)) keys.push(`unique(${name})`);
    if (rest.trim()) throw new Error(`Unparsed DDL column words: ${line}`);
    columns[name] = columnSpec(type, notNull, fallback);
  }
  return { columns, keys: keys.toSorted() };
}

function drizzleSpec(table: MySqlTable): TableSpec {
  const dialect = new MySqlDialect();
  const columns: Record<string, string> = {};
  for (const column of Object.values(getTableColumns(table))) {
    const fallback = column.default;
    columns[column.name] = columnSpec(
      column.getSQLType().toLowerCase(),
      column.notNull,
      fallback === undefined
        ? undefined
        : is(fallback, SQL)
          ? dialect.sqlToQuery(fallback).sql
          : String(fallback),
    );
  }
  const config = getTableConfig(table);
  const keys = [
    ...config.columns.filter((column) => column.primary).map((column) => `primary(${column.name})`),
    ...config.columns.filter((column) => column.isUnique).map((column) => `unique(${column.name})`),
    ...config.primaryKeys.map((key) => `primary(${key.columns.map((c) => c.name).join(",")})`),
    ...config.uniqueConstraints.map(
      (unique) => `unique ${unique.getName()}(${unique.columns.map((c) => c.name).join(",")})`,
    ),
    ...config.indexes.map(
      (index) =>
        `${index.config.unique ? "unique" : "index"} ${index.config.name}(${index.config.columns
          .map((c) => ("name" in c ? c.name : "?"))
          .join(",")})`,
    ),
  ];
  return { columns, keys: keys.toSorted() };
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
    const pending = new Map<string, TableSpec>();
    for (const [table, path] of Object.entries(PENDING_REVIEWED_DDL)) {
      expect(live.has(table), `${table} is deployed: remove its pending-DDL entry`).toBe(false);
      pending.set(table, migrationSpec(readFileSync(new URL(path, import.meta.url), "utf8"), table));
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
      const pendingSpec = pending.get(name);
      const columns =
        live.get(name) ?? (pendingSpec ? new Set(Object.keys(pendingSpec.columns)) : undefined);
      const names = Object.values(getTableColumns(table)).map((column) => column.name);
      for (const column of names) {
        if (!columns?.has(column)) missing.add(`${name}.${column}`);
      }
      // Pending DDL must be exactly what the code declares (Sol r1 finding):
      // the same columns with the same type, nullability and default, and the
      // same primary key and indexes. Not just the names.
      if (!live.has(name) && pendingSpec)
        expect(drizzleSpec(table), `${name} pending DDL`).toEqual(pendingSpec);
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

it("the pending-DDL comparison sees type, nullability, default and key drift, not just names", () => {
  const ddl = (body: string) => `CREATE TABLE sample (\n${body}\n);`;
  const base = migrationSpec(
    ddl(
      "  id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    ),
    "sample",
  );
  expect(base).toEqual({
    columns: {
      id: "char(64) not null nodefault",
      n: 'int unsigned not null default:"0"',
      at: "datetime(3) null nodefault",
    },
    keys: ["index sample_at_idx(at)", "primary(id)"],
  });
  for (const drift of [
    "  id CHAR(36) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NULL DEFAULT 0,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 1,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id),\n  UNIQUE KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL,\n  PRIMARY KEY (id)",
    // Sol r2 d3: an inline UNIQUE, and a literal default that spells the old sentinel.
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL UNIQUE,\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL DEFAULT 'none',\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
    "  id CHAR(64) NOT NULL,\n  n INT UNSIGNED NOT NULL DEFAULT 0,\n  at DATETIME(3) NULL DEFAULT 'nodefault',\n  PRIMARY KEY (id),\n  KEY sample_at_idx (at)",
  ])
    expect(migrationSpec(ddl(drift), "sample")).not.toEqual(base);
  expect(
    migrationSpec(ddl("  id CHAR(64) NOT NULL PRIMARY KEY,\n  e VARCHAR(9) NULL UNIQUE KEY"), "sample")
      .keys,
  ).toEqual(["primary(id)", "unique(e)"]);
  expect(() => migrationSpec(ddl("  FOREIGN KEY (x) REFERENCES y (id)"), "sample")).toThrow();
  expect(() => migrationSpec(ddl("  id INT NOT NULL AUTO_INCREMENT"), "sample")).toThrow();
});
