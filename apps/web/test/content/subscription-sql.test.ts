import { afterEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { SEND_WINDOW_PURPOSES } from "../../src/signup/native-signup-identifiers";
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
// PR 172 L9: native signup's checkout tokens, and expired email-limit markers, are the
// only VerificationToken rows this writer touches, by statement and by identifier bind.
const CHECKOUT = `signup-checkout:${"a".repeat(64)}`;
const tokenStatements = {
  insert:
    "insert into `egghead_VerificationToken` (`identifier`, `token`, `expires`, `createdAt`) values (?, ?, ?, ?)",
  "delete one":
    "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` = ?",
  "delete many":
    "delete from `egghead_VerificationToken` where `egghead_VerificationToken`.`identifier` in (?, ?)",
  burn: "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` = ? and `egghead_VerificationToken`.`token` = ? and `egghead_VerificationToken`.`expires` > ?)",
} as const;
const tokenBinds = (statement: keyof typeof tokenStatements, identifier: string) =>
  ({
    insert: [identifier, "token", "2026-12-16 00:00:00.000", "2026-12-15 00:00:00.000"],
    "delete one": [identifier],
    "delete many": [CHECKOUT, identifier],
    burn: [identifier, "token", "2026-12-15 00:00:00.000"],
  })[statement];
it.each(["insert", "delete one", "delete many", "burn"] as const)(
  "PR 172 L9: %s takes a signup-checkout identifier and refuses any other",
  (statement) => {
    const sql = tokenStatements[statement];
    expect(membershipQuery(sql, tokenBinds(statement, CHECKOUT)).options.sql).toBe(sql);
    for (const identifier of [
      `signup-link:${"a".repeat(64)}`,
      `signup-checkout:${"A".repeat(64)}`,
      `signup-checkout:${"a".repeat(63)}`,
      `signup-checkout:${"a".repeat(65)}`,
      `signup-checkout:${"a".repeat(64)}\n`,
      `x-signup-checkout:${"a".repeat(64)}`,
      "buyer@example.invalid",
    ])
      expect(() => membershipQuery(sql, tokenBinds(statement, identifier)), identifier).toThrow(
        "Statement outside the membership writer",
      );
  },
);
describe("the daily sweep of email-limit markers", () => {
  const find =
    "select `identifier` from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` like ? and `egghead_VerificationToken`.`expires` < ?) limit ?";
  const drop =
    "delete from `egghead_VerificationToken` where (`egghead_VerificationToken`.`identifier` in (?, ?) and `egghead_VerificationToken`.`expires` < ?)";
  const AT = "2026-12-28 00:00:00.000";
  const marker = `signin-link-send:${"a".repeat(64)}`;
  const outside = "Statement outside the membership writer";
  it("knows every kind of limit", () => {
    expect(SEND_WINDOW_PURPOSES).toEqual([
      "team-invite-send",
      "signup-held-send",
      "checkout-link-send",
      "signin-link-send",
      "payment-note-send",
      "signup-form-send",
      "hold-lift-send",
      "old-account-link",
      "old-account-send",
      "old-account-site",
    ]);
  });

  it("looks for a limit's own markers and nothing else", () => {
    for (const purpose of SEND_WINDOW_PURPOSES)
      expect(membershipQuery(find, [`${purpose}:%`, AT, 100]).options.sql).toBe(find);
    for (const pattern of [
      "%",
      "signup-checkout:%",
      "signup-link:%",
      "signin-link-send:%%",
      "x%",
      1,
    ])
      expect(() => membershipQuery(find, [pattern, AT, 100]), String(pattern)).toThrow(outside);
  });
  it("deletes only a limit's own markers", () => {
    expect(membershipQuery(drop, [marker, marker, AT]).options.sql).toBe(drop);
    for (const other of [
      CHECKOUT,
      `signup-link:${"a".repeat(64)}`,
      "buyer@example.invalid",
      `${marker}a`,
      "signin-link-send:%",
      null,
    ])
      expect(() => membershipQuery(drop, [marker, other, AT]), String(other)).toThrow(outside);
  });
});
it("PR 172 L9: a non-string identifier bind is refused", () => {
  expect(() => membershipQuery(tokenStatements["delete one"], [1])).toThrow(
    "Statement outside the membership writer",
  );
  expect(() => membershipQuery(tokenStatements["delete one"], [null])).toThrow(
    "Statement outside the membership writer",
  );
});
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
