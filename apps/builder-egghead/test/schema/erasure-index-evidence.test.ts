import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { z } from "zod";

// The pinned kit ESM bundle dynamically requires fs under Vitest. Use its public
// CommonJS entrypoint and validate the one exported function, without changing config.
const snapshot = z.object({ tables: z.record(z.string(), z.object({
  name: z.string(),
  columns: z.record(z.string(), z.object({ name: z.string(), type: z.string(), notNull: z.boolean(), primaryKey: z.boolean(), default: z.unknown().optional() })),
  indexes: z.record(z.string(), z.object({ columns: z.array(z.string()), isUnique: z.boolean() })),
  compositePrimaryKeys: z.record(z.string(), z.object({ columns: z.array(z.string()) })),
  uniqueConstraints: z.record(z.string(), z.unknown()),
})) });
function serializer(packageFile: URL) {
  const kit: unknown = createRequire(packageFile)("drizzle-kit/api");
  // Parse the metadata we consume, so a dependency declaration cannot turn it into unknown/any.
  return z.object({
    generateMySQLDrizzleJson: z.custom<(tables: Record<string, unknown>) => unknown>((value) => typeof value === "function"),
  }).parse(kit).generateMySQLDrizzleJson;
}
import { ERASURE_READ_INDEXES } from "@egghead/core/erasure-read-indexes";
import { expect, it, vi } from "vitest";

const liveSql = readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8");
function defaultValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("Unexpected Invite default type");
  if (/^\x27.*\x27$/s.test(value)) return value;
  const normalized = value.toLowerCase().replace(/current_timestamp(?:\(\))?/g, "now()").replace(/[()\s]/g, "");
  return normalized === "null" ? null : normalized;
}
function operatorInvite() {
  const block = liveSql.match(/CREATE TABLE `egghead_Invite` \(([\s\S]*?)\n\)[^;]*;/)?.[1];
  if (!block) throw new Error("Missing operator Invite DDL");
  const columns = [...block.matchAll(/^\s+`([^`]+)`\s+([a-z]+(?:\([^\n]*?\))?)([^\n]*)/gim)].map((match) => {
    const [, name, type, suffix] = match;
    if (!name || !type || suffix === undefined) throw new Error("Invalid operator Invite column");
    return { name, type, notNull: /NOT NULL/.test(suffix), default: defaultValue(suffix.replace(/,\s*$/, "").match(/DEFAULT\s+(.+)$/)?.[1]) };
  }).toSorted((a, b) => a.name.localeCompare(b.name));
  const primary = block.match(/PRIMARY KEY \(`([^`]+)`\)/)?.[1];
  if (!primary) throw new Error("Missing Invite primary key");
  expect(columns).toHaveLength(11);
  expect([...block.matchAll(/^\s+(?:PRIMARY KEY|(?:UNIQUE )?KEY )/gm)]).toHaveLength(1);
  return { columns, primary: [primary] };
}

it("offline generation of both configured entrypoints retains all thirteen indexes and exact Invite parity", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  try {
    const schemas = [["builder", await import("../../src/db/schema"), new URL("../../package.json", import.meta.url)], ["web", await import("../../../web/src/db/schema"), new URL("../../../web/package.json", import.meta.url)]] as const;
    const expectedIndexes = Object.entries(ERASURE_READ_INDEXES).flatMap(([table, indexes]) => Object.entries(indexes).map(([name, column]) => `egghead_${table}.${name}:${column}`)).toSorted();
    const captured = operatorInvite();
    const parity = [];
    for (const [app, schema, packageFile] of schemas) {
      // Offline public serializer only. Never import a config that can resolve credentials or call push.
      const generated = snapshot.parse(await serializer(packageFile)(schema));
      const actual = Object.values(generated.tables).flatMap((table) => Object.entries(table.indexes).filter(([name]) => name.startsWith("erasure_")).map(([name, index]) => `${table.name}.${name}:${index.columns.join(",")}`)).toSorted();
      expect(actual).toEqual(expectedIndexes);
      const invite = generated.tables["egghead_Invite"];
      if (!invite) throw new Error("Configured schema omitted Invite");
      const columns = Object.values(invite.columns).map((column) => ({ name: column.name, type: column.type, notNull: column.notNull, default: defaultValue(column.default) })).toSorted((a, b) => a.name.localeCompare(b.name));
      const primary = [...new Set([...Object.values(invite.columns).filter((column) => column.primaryKey).map((column) => column.name), ...Object.values(invite.compositePrimaryKeys).flatMap((key) => key.columns)])].toSorted();
      expect({ columns, primary }).toEqual(captured);
      expect(Object.keys(invite.uniqueConstraints)).toEqual([]);
      expect(Object.keys(invite.indexes).toSorted()).toEqual(["erasure_inviter_idx", "erasure_user_idx"]);
      expect(Object.values(invite.indexes).map((index) => index.isUnique)).toEqual([false, false]);
      parity.push({ app, columns, primary, addedIndexes: Object.keys(invite.indexes).toSorted() });
      console.info(JSON.stringify({ event: "erasure-configured-schema-generation", app, tables: Object.keys(generated.tables).length, indexes: actual }));
    }
    expect(parity[0]?.columns).toEqual(parity[1]?.columns);
    console.info(JSON.stringify({ event: "erasure-invite-parity", operator: captured, generated: parity, differencesApartFromTwoIndexes: [] }));
    const builderConfig = readFileSync(new URL("../../drizzle.config.ts", import.meta.url), "utf8");
    const webConfig = readFileSync(new URL("../../../web/drizzle.config.ts", import.meta.url), "utf8");
    expect(builderConfig).toContain("schema: ['./src/db/schema.ts']");
    expect(webConfig).toContain('schema: "./src/db/schema.ts"');
    const packageJson: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(packageJson).toMatchObject({ scripts: { "db:generate": "dotenv drizzle-kit generate", "db:push": "dotenv drizzle-kit push" } });
  } finally { vi.unstubAllEnvs(); }
});
