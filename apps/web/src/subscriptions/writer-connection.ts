import type mysql from "mysql2/promise";
import { FixedMessageError } from "./alerts";
import { allowedMembershipBinds, allowedMembershipStatement } from "./writer-statements";
import { assertMembershipWritesAllowed } from "./write-policy";

function refuse(): never {
  throw new FixedMessageError("Statement outside the membership writer");
}

function data(source: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, "value")) refuse();
  return descriptor.value;
}

/** Drizzle passes SQL separately from the parameters. Rebuild the driver
 * options and copy only scalar binds, never caller-owned objects or callbacks.
 * mysql2 uses object properties as SQL assignments for some parameter types.
 */
/** Which exact statements and binds a guarded connection may send. */
export type StatementPolicy = {
  readonly statement: (sql: string) => boolean;
  readonly binds: (sql: string, values: readonly unknown[]) => boolean;
};

const MEMBERSHIP_WRITER: StatementPolicy = {
  statement: allowedMembershipStatement,
  binds: allowedMembershipBinds,
};

export function membershipQuery(
  statement: unknown,
  direct?: unknown,
  policy: StatementPolicy = MEMBERSHIP_WRITER,
) {
  if (typeof statement !== "string" && (!statement || typeof statement !== "object")) refuse();
  const sql = typeof statement === "string" ? statement : data(statement, "sql");
  if (typeof sql !== "string" || !policy.statement(sql)) refuse();
  const embedded = typeof statement === "string" ? undefined : data(statement, "values");
  if (direct !== undefined && embedded !== undefined) refuse();
  const raw = direct ?? embedded ?? [];
  const count = sql.split("?").length - 1;
  if (!Array.isArray(raw) || data(raw, "length") !== count) refuse();
  const values: Array<string | boolean | number | bigint | null | Date> = [];
  for (let n = 0; n < count; n++) {
    const item = data(raw, n);
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      typeof item === "bigint" ||
      (typeof item === "number" && Number.isFinite(item))
    )
      values.push(item);
    else if (item instanceof Date && Number.isFinite(Date.prototype.getTime.call(item)))
      values.push(new Date(Date.prototype.getTime.call(item)));
    else refuse();
  }
  if (!policy.binds(sql, values)) refuse();
  const options: mysql.QueryOptions = {
    sql,
    rowsAsArray: typeof statement === "object" && data(statement, "rowsAsArray") === true,
    typeCast: (field, next) =>
      ["TIMESTAMP", "DATETIME", "DATE"].includes(field.type) ? field.string() : next(),
  };
  return { options, values };
}

/** Only expose the Drizzle mysql2 protocol. In particular, a transaction must
 * use the same checks as a pool query. Do not expose the callback connection.
 */
export function membershipConnection<T extends mysql.Pool | mysql.PoolConnection>(
  connection: T,
  policy: StatementPolicy = MEMBERSHIP_WRITER,
): T {
  // A frozen empty target keeps descriptors, own keys, prototypes and
  // mutations away from the driver. Only these bound operations see it.
  const target = connection;
  return new Proxy<T>(Object.freeze(Object.create(null)), {
    // Drizzle tests this capability with `in` to pin each transaction
    // to one pooled connection. Never advertise it on a checked-out connection.
    has(_facade, property) {
      return property === "getConnection" && "getConnection" in target;
    },
    get(_facade, property) {
      if (property === "constructor") return target.constructor;
      if (property === "getConnection" && "getConnection" in target)
        return async () => membershipConnection(await target.getConnection(), policy);
      if (property === "release" && "release" in target) return () => target.release();
      if (property === "query" || property === "execute")
        return (statement: unknown, direct?: unknown) => {
          // Finish or release a transaction even if configuration is lost.
          const { options, values } = membershipQuery(statement, direct, policy);
          if (options.sql !== "rollback") assertMembershipWritesAllowed();
          return property === "query"
            ? target.query(options, values)
            : target.execute(options, values);
        };
      return undefined;
    },
  });
}
