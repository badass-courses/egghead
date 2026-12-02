import { expect, it, vi } from "vitest";
import {
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_QUERY,
  GrantSchemaMissing,
  verifyGrantSchema,
  invalidateGrantSchema,
} from "../grants/schema";
import { createMysqlGrantStore, type GrantConnection } from "../grants/mysql-store";
it("timeout is store-unavailable, not a schema mismatch, and retries the query", async () => {
  const timeout = Object.assign(new Error("private timeout detail"), { code: "ETIMEDOUT" });
  const execute = vi
    .fn<GrantConnection["execute"]>()
    .mockRejectedValueOnce(timeout)
    .mockResolvedValue([GRANT_SCHEMA_COLUMNS, []]);
  await expect(verifyGrantSchema({ execute }, "timeout-r7")).rejects.toMatchObject({
    code: "grant_store_unavailable",
  });
  await expect(verifyGrantSchema({ execute }, "timeout-r7")).resolves.toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(2);
  invalidateGrantSchema("timeout-r7");
});
it("validates the exact seven 0002 semantic column shapes", async () => {
  await expect(
    verifyGrantSchema({ execute: async () => [GRANT_SCHEMA_COLUMNS, []] }),
  ).resolves.toBeUndefined();
});
it("metadata comparison ignores result row order and physical column positions", async () => {
  const rows = GRANT_SCHEMA_COLUMNS.toReversed().map((row, index) =>
    Object.assign({}, row, { position: 100 - index }),
  );
  await expect(verifyGrantSchema({ execute: async () => [rows, []] })).resolves.toBeUndefined();
});
it("a target pass is single-flight and process-lifetime cached; failure allows a re-check", async () => {
  const execute = vi.fn<GrantConnection["execute"]>(async () => [GRANT_SCHEMA_COLUMNS, []]),
    db = { execute },
    key = "synthetic-cache";
  await Promise.all([verifyGrantSchema(db, key), verifyGrantSchema(db, key)]);
  await verifyGrantSchema(db, key);
  expect(execute).toHaveBeenCalledTimes(1);
  invalidateGrantSchema(key);
  execute.mockResolvedValueOnce([[], []]);
  await expect(verifyGrantSchema(db, key)).rejects.toBeInstanceOf(GrantSchemaMissing);
  await verifyGrantSchema(db, key);
  expect(execute).toHaveBeenCalledTimes(3);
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
