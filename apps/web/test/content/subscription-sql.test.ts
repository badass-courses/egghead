import { expect, it, vi, afterEach } from "vitest";
import mysql from "mysql2/promise";
import { membershipQuery, membershipConnection } from "../../src/subscriptions/writer-connection";
import { allowedMembershipStatement } from "../../src/subscriptions/writer-statements";

const reservation =
  "update `egghead_Organization` set `fields` = ? where `egghead_Organization`.`id` = ?";
const remove =
  "delete from `egghead_OrganizationMembership` where `egghead_OrganizationMembership`.`id` in (?)";
afterEach(() => vi.unstubAllEnvs());
it("allows only the reviewed parameterized operations, including bounded team removals", () => {
  expect(membershipQuery(reservation, ["{}", "org"]).options.sql).toBe(reservation);
  expect(allowedMembershipStatement(remove)).toBe(true);
  expect(allowedMembershipStatement(remove.replace("?", Array(100).fill("?").join(", ")))).toBe(
    true,
  );
  expect(allowedMembershipStatement(remove.replace("?", Array(101).fill("?").join(", ")))).toBe(
    false,
  );
});
it.each([
  "delete from `egghead_OrganizationMembership`",
  "delete from `egghead_User` where `id` = ?",
  "update `egghead_ContentResource` set `fields` = ? where `id` = ?",
  "update `egghead_User` set `role` = ? where `id` = ?",
  "insert into `egghead_Account` (`userId`) values (?)",
  "select * from `egghead_User`",
  "drop table egghead_Entitlement",
  reservation + " or true",
  reservation + "; commit",
  reservation.replace("where", "/* where"),
  reservation.replace("fields", "name"),
  remove.replace("?", "SELECT id FROM egghead_User"),
  "START TRANSACTION; SELECT 1",
  "call do_something()",
])("blocks unreviewed SQL %s", (sql) => expect(allowedMembershipStatement(sql)).toBe(false));
it("reads only data properties, copies binds and never hands mysql2 an object to expand", () => {
  const getter = vi.fn(() => reservation);
  const callback = vi.fn();
  expect(() => membershipQuery(Object.defineProperty({}, "sql", { get: getter }), [])).toThrow();
  expect(getter).not.toHaveBeenCalled();
  expect(() =>
    membershipQuery({ sql: reservation, values: ["{}", "org"] }, ["{}", "org"]),
  ).toThrow();
  for (const bad of [
    null,
    ["one"],
    [["bad"], "org"],
    [{ toSqlString: callback }, "org"],
    ["a", "b", "c"],
  ])
    expect(() => membershipQuery(reservation, bad)).toThrow();
  const args = ["{}", "id"];
  const safe = membershipQuery({ sql: reservation, values: args, typeCast: callback });
  args[0] = "changed";
  expect(safe.values).toEqual(["{}", "id"]);
  expect(safe.options.typeCast).not.toBe(callback);
  expect(callback).not.toHaveBeenCalled();
});
it("denies arbitrary access on the pool before opening a connection", async () => {
  const pool = mysql.createPool({ host: "127.0.0.1", port: 1 });
  try {
    const guarded = membershipConnection(pool);
    expect(guarded.pool).toBeUndefined();
    expect(Object.getOwnPropertyDescriptors(guarded)).toEqual({});
    expect(Reflect.ownKeys(guarded)).toEqual([]);
    expect(Object.getPrototypeOf(guarded)).toBeNull();
    expect("pool" in guarded).toBe(false);
    expect("getConnection" in guarded).toBe(true);
    expect(Reflect.set(guarded, "pool", pool)).toBe(false);
    expect(Reflect.defineProperty(guarded, "query", { value: vi.fn() })).toBe(false);
    expect(Reflect.get(guarded, "connection")).toBeUndefined();
    expect(() => guarded.query("SELECT * FROM egghead_User")).toThrow("outside");
    expect(() => guarded.execute("DELETE FROM egghead_Entitlement")).toThrow("outside");
    vi.stubEnv("EGGHEAD_RUNTIME", "beta");
    expect(() => guarded.query(reservation, ["{}", "id"])).toThrow();
  } finally {
    await pool.end();
  }
});
