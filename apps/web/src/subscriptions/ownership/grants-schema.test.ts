import { expect, it, vi } from "vitest";
import {
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_QUERY,
  GrantSchemaMissing,
  verifyGrantSchema,
} from "../grants/schema";
import { createMysqlGrantStore, type GrantConnection } from "../grants/mysql-store";
it("validates the exact seven 0002 columns, defaults, binary keys and order", async () => {
  await expect(
    verifyGrantSchema({ execute: async () => [GRANT_SCHEMA_COLUMNS, []] }),
  ).resolves.toBeUndefined();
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
  const execute = vi.fn<GrantConnection["execute"]>(async () => [rows, []]),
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
