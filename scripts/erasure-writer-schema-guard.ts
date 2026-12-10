import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { retainedWriterPolicies } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";

// These live only in the dedicated shadow database, never the main erasure DB.
const notWriterTables = new Map([
  ["ShadowEventClaim", "dedicated shadow DB coordination, not a main-DB writer"],
  ["ShadowRecord", "dedicated shadow DB observations, not a main-DB writer"],
]);

export function createdTables(source: string, file: string): string[] {
  const sql = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\r\n]*/g, " ");
  const rawCount = [...sql.matchAll(/\bCREATE\s+TABLE\b/gi)].length;
  const id = '(?:`[A-Za-z_][A-Za-z0-9_$]*`|"[A-Za-z_][A-Za-z0-9_$]*"|[A-Za-z_][A-Za-z0-9_$]*)';
  const pattern = new RegExp(
    `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${id}(?:\\s*\\.\\s*${id})*)\\s*(?=\\(|AS\\b|LIKE\\b)`,
    "gi",
  );
  const matches = [...sql.matchAll(pattern)];
  if (rawCount !== matches.length)
    throw new Error(
      `Unparsed CREATE TABLE in ${file}: counted ${rawCount}, parsed ${matches.length}`,
    );
  return matches.map((match) => {
    const qualified = match[1];
    const name = qualified?.split(".").at(-1)?.trim().replace(/[`"]/g, "");
    if (!name) throw new Error(`Missing table name in ${file}`);
    return name;
  });
}

export async function writerSqlFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    await sequence(await readdir(directory, { withFileTypes: true }), async (entry) => {
      if (entry.name === "node_modules" || entry.name === ".git") return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".sql")) {
        const parts = relative(root, path).split(sep);
        if (
          parts.slice(0, -1).includes("migrations") ||
          (parts.length === 3 && parts[0] === "scripts" && parts[1] === "sql")
        )
          found.push(path);
      }
    });
  };
  await walk(root);
  return found.toSorted();
}

export async function assertWriterCoverage(
  root: string,
  policies: ReadonlyMap<string, string> = retainedWriterPolicies,
): Promise<{ files: number; tables: number }> {
  const files = await writerSqlFiles(root);
  if (!files.length) throw new Error("No migration or scripts/sql files discovered");
  const seen = new Set<string>();
  await sequence(files, async (file) => {
    for (const name of createdTables(await readFile(file, "utf8"), relative(root, file))) {
      // Explicit not-an-unprefixed-writer exception: egghead_ tables already use
      // isOwnedTable's prefix rule and the main erasure inventory/policy checks.
      if (!policies.has(name) && !name.startsWith("egghead_") && !notWriterTables.has(name))
        throw new Error(
          `Missing retained-writer policy or explicit not-a-writer exception for ${name} (${relative(root, file)})`,
        );
      seen.add(name);
    }
  });
  for (const name of policies.keys())
    if (!seen.has(name))
      throw new Error(`Retained-writer policy has no discovered CREATE TABLE: ${name}`);
  return { files: files.length, tables: seen.size };
}

export function isSuppressionRead(sql: string): boolean {
  return /\bFROM\s+(?:(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?[`"]?egghead_ErasureSuppression[`"]?(?=\s|;|$)/i.test(
    sql,
  );
}
