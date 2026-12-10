import { expect, it, vi } from "vitest";
import {
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_QUERY,
  GrantSchemaMissing,
  verifyGrantSchema,
  invalidateGrantSchema,
} from "../grants/schema";
import { createMysqlGrantStore, type GrantConnection } from "../grants/mysql-store";
const tables = [
  { tableName: "GrantEventParked", engine: "InnoDB" },
  { tableName: "GrantEventResolution", engine: "InnoDB" },
];
function metadata(rows: unknown = GRANT_SCHEMA_COLUMNS, engines: unknown = tables) {
  return vi.fn<GrantConnection["execute"]>(async (sql) => {
    // Model Vitess's planner, not a permissive MySQL-only mock.
    if (/\bEXISTS\s*\(/i.test(sql)) throw new Error("missing bind var c_TABLE_NAME");
    return [sql.includes("information_schema.COLUMNS") ? rows : engines, []];
  });
}
it("uses two plain, bounded, case-sensitive metadata queries that Vitess can plan", async () => {
  const execute = metadata();
  await expect(verifyGrantSchema({ execute })).resolves.toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(2);
  for (const [sql, values] of execute.mock.calls) {
    expect(sql).toContain("/*vt+ QUERY_TIMEOUT_MS=2000 */");
    expect(sql).toContain("BINARY TABLE_NAME IN ('GrantEventParked', 'GrantEventResolution')");
    expect(sql).not.toMatch(/\bEXISTS\s*\(/i);
    expect(values).toEqual([]);
  }
  expect(execute.mock.calls[0]?.[0]).toContain("information_schema.COLUMNS");
  expect(execute.mock.calls[1]?.[0]).toContain("information_schema.TABLES");
});
it.each(["COLUMNS", "TABLES"])(
  "%s query errors are unavailable and allow retry",
  async (source) => {
    const healthy = metadata();
    let fail = true;
    const execute = vi.fn<GrantConnection["execute"]>(async (sql, values) => {
      if (fail && sql.includes(`information_schema.${source}`)) {
        fail = false;
        throw Object.assign(new Error("private timeout detail"), { code: "ETIMEDOUT" });
      }
      return healthy(sql, values);
    });
    const key = `timeout-${source}`;
    await expect(verifyGrantSchema({ execute }, key)).rejects.toMatchObject({
      code: "grant_store_unavailable",
    });
    await expect(verifyGrantSchema({ execute }, key)).resolves.toBeUndefined();
    invalidateGrantSchema(key);
  },
);
it("validates the exact seven 0002 semantic column shapes", async () => {
  await expect(verifyGrantSchema({ execute: metadata() })).resolves.toBeUndefined();
});
it("metadata comparison ignores result row order and physical column positions", async () => {
  const rows = GRANT_SCHEMA_COLUMNS.toReversed().map((row, index) =>
    Object.assign({}, row, { position: 100 - index }),
  );
  await expect(
    verifyGrantSchema({ execute: metadata(rows, tables.toReversed()) }),
  ).resolves.toBeUndefined();
});
it("a target pass is single-flight and process-lifetime cached; failure allows a re-check", async () => {
  const execute = metadata(),
    db = { execute },
    key = "synthetic-cache";
  await Promise.all([verifyGrantSchema(db, key), verifyGrantSchema(db, key)]);
  await verifyGrantSchema(db, key);
  expect(execute).toHaveBeenCalledTimes(2);
  invalidateGrantSchema(key);
  execute.mockResolvedValueOnce([[], []]);
  await expect(verifyGrantSchema(db, key)).rejects.toBeInstanceOf(GrantSchemaMissing);
  await verifyGrantSchema(db, key);
  expect(execute).toHaveBeenCalledTimes(5);
  invalidateGrantSchema(key);
});
it.each([
  { rows: [] },
  { rows: GRANT_SCHEMA_COLUMNS.slice(1) },
  {
    rows: GRANT_SCHEMA_COLUMNS.map((row, index) =>
      index === 0 ? { ...row, columnType: "varchar(191)" } : row,
    ),
  },
  { rows: [...GRANT_SCHEMA_COLUMNS, { ...GRANT_SCHEMA_COLUMNS[0], columnName: "unexpected" }] },
])("refuses missing or mismatched schema before any persistent write", async ({ rows }) => {
  const execute = metadata(rows),
    work = vi.fn();
  const store = createMysqlGrantStore(
    "mysql://synthetic:synthetic@localhost/schema_test",
    "synthetic",
    "schema_test",
    async () => ({
      execute,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      end: async () => {},
    }),
  );
  await expect(store.process("evt_schema", work)).rejects.toBeInstanceOf(GrantSchemaMissing);
  expect(work).not.toHaveBeenCalled();
  expect(execute.mock.calls).toEqual([[GRANT_SCHEMA_QUERY, []]]);
});
it.each(
  [
    [],
    tables.slice(1),
    tables.slice(0, 1),
    tables.map((table, index) => (index === 0 ? { ...table, engine: "MyISAM" } : table)),
    tables.map((table, index) => (index === 1 ? { ...table, engine: "MyISAM" } : table)),
    tables.map((table) => Object.assign({}, table, { engine: null })),
    [tables[0], tables[0]],
    [...tables, { tableName: "Other", engine: "InnoDB" }],
    tables.map((table) => Object.assign({}, table, { tableName: table.tableName.toLowerCase() })),
  ].map((engines) => ({ engines })),
)(
  "refuses missing, duplicate, extra, case-mismatched or non-InnoDB tables: $engines",
  async ({ engines }) => {
    await expect(
      verifyGrantSchema({ execute: metadata(GRANT_SCHEMA_COLUMNS, engines) }),
    ).rejects.toBeInstanceOf(GrantSchemaMissing);
  },
);
