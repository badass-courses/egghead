import { z } from "zod";
export const GRANT_SCHEMA_QUERY =
  "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ TABLE_NAME AS tableName, COLUMN_NAME AS columnName, ORDINAL_POSITION AS position, COLUMN_TYPE AS columnType, IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, COLUMN_KEY AS `key`, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND BINARY TABLE_NAME IN ('GrantEventParked', 'GrantEventResolution') ORDER BY TABLE_NAME, ORDINAL_POSITION";
export const GRANT_SCHEMA_TABLES_QUERY =
  "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ TABLE_NAME AS tableName, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND BINARY TABLE_NAME IN ('GrantEventParked', 'GrantEventResolution')";
const table = z.object({ tableName: z.string(), engine: z.string().nullable() });
export const GRANT_SCHEMA_TABLES: readonly z.infer<typeof table>[] = [
  { tableName: "GrantEventParked", engine: "InnoDB" },
  { tableName: "GrantEventResolution", engine: "InnoDB" },
];
const column = z.object({
  tableName: z.string(),
  columnName: z.string(),
  position: z.coerce.number().int(),
  columnType: z.string(),
  nullable: z.string(),
  charset: z.string().nullable(),
  collation: z.string().nullable(),
  key: z.string(),
  defaultValue: z.string().nullable(),
  extra: z.string(),
});
export const GRANT_SCHEMA_COLUMNS: readonly z.infer<typeof column>[] = [
  {
    tableName: "GrantEventParked",
    columnName: "stripeEventId",
    position: 1,
    columnType: "varchar(255)",
    nullable: "NO",
    charset: "ascii",
    collation: "ascii_bin",
    key: "PRI",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventParked",
    columnName: "parkedAt",
    position: 2,
    columnType: "bigint unsigned",
    nullable: "NO",
    charset: null,
    collation: null,
    key: "",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventParked",
    columnName: "reason",
    position: 3,
    columnType: "varchar(64)",
    nullable: "NO",
    charset: "ascii",
    collation: "ascii_bin",
    key: "",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventResolution",
    columnName: "stripeEventId",
    position: 1,
    columnType: "varchar(255)",
    nullable: "NO",
    charset: "ascii",
    collation: "ascii_bin",
    key: "PRI",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventResolution",
    columnName: "resolvedAt",
    position: 2,
    columnType: "bigint unsigned",
    nullable: "NO",
    charset: null,
    collation: null,
    key: "",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventResolution",
    columnName: "operator",
    position: 3,
    columnType: "varchar(64)",
    nullable: "NO",
    charset: "ascii",
    collation: "ascii_bin",
    key: "",
    defaultValue: null,
    extra: "",
  },
  {
    tableName: "GrantEventResolution",
    columnName: "receipt",
    position: 4,
    columnType: "json",
    nullable: "NO",
    charset: null,
    collation: null,
    key: "",
    defaultValue: null,
    extra: "",
  },
];
export class GrantSchemaMissing extends Error {
  readonly code = "grant_schema_missing";
  constructor(options?: ErrorOptions) {
    super("grant_schema_missing", options);
    this.name = "GrantSchemaMissing";
  }
}
export class GrantStoreUnavailable extends Error {
  readonly code = "grant_store_unavailable";
  constructor(options?: ErrorOptions) {
    super("grant_store_unavailable", options);
    this.name = "GrantStoreUnavailable";
  }
}
const verified = new Map<string, Promise<void>>();
export function invalidateGrantSchema(key: string) {
  verified.delete(key);
}
function semanticColumns(rows: readonly z.infer<typeof column>[]) {
  return rows
    .map((row) => column.omit({ position: true }).parse(row))
    .toSorted(
      (a, b) => a.tableName.localeCompare(b.tableName) || a.columnName.localeCompare(b.columnName),
    );
}
async function checkGrantSchema(db: {
  execute(sql: string, values: (string | number | null)[]): Promise<unknown>;
}): Promise<void> {
  try {
    const rows = z
      .tuple([z.array(column), z.unknown()])
      .parse(await db.execute(GRANT_SCHEMA_QUERY, []))[0];
    if (
      JSON.stringify(semanticColumns(rows)) !==
      JSON.stringify(semanticColumns(GRANT_SCHEMA_COLUMNS))
    )
      throw new GrantSchemaMissing();
    // Separate metadata reads avoid Vitess's correlated information_schema planner.
    const tables = z
      .tuple([z.array(table), z.unknown()])
      .parse(await db.execute(GRANT_SCHEMA_TABLES_QUERY, []))[0];
    if (
      tables.length !== GRANT_SCHEMA_TABLES.length ||
      !GRANT_SCHEMA_TABLES.every(
        (expected) =>
          tables.filter(
            (actual) =>
              actual.tableName === expected.tableName && actual.engine === expected.engine,
          ).length === 1,
      )
    )
      throw new GrantSchemaMissing();
  } catch (error) {
    if (error instanceof GrantSchemaMissing) throw error;
    throw new GrantStoreUnavailable({ cause: error });
  }
}
export async function verifyGrantSchema(
  db: { execute(sql: string, values: (string | number | null)[]): Promise<unknown> },
  key?: string,
): Promise<void> {
  if (!key) return checkGrantSchema(db);
  const cached = verified.get(key);
  if (cached) return cached;
  const pending = checkGrantSchema(db).catch((error) => {
    if (verified.get(key) === pending) verified.delete(key);
    throw error;
  });
  verified.set(key, pending);
  return pending;
}
