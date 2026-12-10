import { readFileSync } from "node:fs";
import { getTableColumns, getTableName } from "drizzle-orm";
import { expect, it } from "vitest";
import { erasureSuppression as builderTable } from "../../src/db/erasure-suppression";
import { erasureSuppression as webTable } from "../../../web/src/db/erasure-suppression";

it("both pending erasure tables match the unapplied manual DDL, not the live snapshot", () => {
  const ddl = readFileSync(new URL("../../../../scripts/sql/erasure-suppression.sql", import.meta.url), "utf8");
  expect(ddl).toMatch(/CREATE TABLE egghead_ErasureSuppression/);
  const baseNames = [...ddl.matchAll(/^\s+(\w+)\s+(?:varchar|timestamp)\b/gm)].map((match) => match[1]).toSorted();
  const returnedUpgrade = readFileSync(new URL("../../../../scripts/sql/returned-payer-lift.sql", import.meta.url), "utf8");
  const returnedNames = [...returnedUpgrade.matchAll(/ADD COLUMN (\w+)/g)].map((match) => match[1]).toSorted();
  expect(returnedNames).toEqual(["railsReturnedAt", "railsReturnedUserId", "reErasedAt"].toSorted());
  const names = [...baseNames, ...returnedNames].toSorted();
  expect(returnedUpgrade).not.toMatch(/INSERT INTO|DROP TABLE|DELETE FROM/);
  for (const table of [builderTable, webTable]) {
    expect(getTableName(table)).toBe("egghead_ErasureSuppression");
    expect(Object.values(getTableColumns(table)).map((column) => column.name).toSorted()).toEqual(names);
    expect(getTableColumns(table).hmac.primary).toBe(true);
  }
  expect(ddl).toMatch(/PRIMARY KEY \(hmac\)/);
  expect(ddl).not.toMatch(/INSERT INTO|DROP TABLE|DELETE FROM/);
  const upgrade = readFileSync(new URL("../../../../scripts/sql/erasure-self-service.sql", import.meta.url), "utf8");
  expect([...upgrade.matchAll(/ADD COLUMN (\w+)/g)].map((match) => match[1]).toSorted()).toEqual(baseNames.filter((name) => !["hmac", "source", "createdAt"].includes(name ?? "")));
  expect(upgrade).not.toMatch(/INSERT INTO|DROP TABLE|DELETE FROM/);
});
