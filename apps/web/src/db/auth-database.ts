import mysql from "mysql2/promise";
import { AUTH_QUERY_FINGERPRINTS, authQueryFingerprint } from "./auth-query-fingerprints";

import { isLoginOnlyCanary, requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getEggheadRuntime } from "../runtime";
import { getEnv } from "../env";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "./local-docker";

import { isLoginOnlyDeferredExecution } from "../coursebuilder/login-only-deferred-work";

let pool: mysql.Pool | undefined;
let deferredTokenPool: mysql.Pool | undefined;
const refusal = "Refusing a statement outside the beta auth capability";
const permittedQueries = new Set<string>(Object.values(AUTH_QUERY_FINGERPRINTS));

function ownDataValue(source: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error(refusal);
  return descriptor.value;
}

/** Snapshot data properties only, without ever invoking caller-owned accessors. */
function snapshotAuthStatement(statement: unknown) {
  if (typeof statement === "string")
    return { sql: statement, options: { sql: statement }, embedded: undefined };
  if (typeof statement !== "object" || statement === null) throw new Error(refusal);
  const prototype: unknown = Object.getPrototypeOf(statement);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(refusal);
  const snapshot: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(statement)) {
    if (typeof key !== "string") throw new Error(refusal);
    Object.defineProperty(snapshot, key, { value: ownDataValue(statement, key), enumerable: true });
  }
  const { sql, values: embedded, ...options } = snapshot;
  if (typeof sql !== "string") throw new Error(refusal);
  return { sql, options: { ...options, sql }, embedded };
}

/** Exact prepared-query capability, never an attempt to parse arbitrary SQL. */
export function assertAuthStatement(statement: unknown) {
  const { sql: text } = snapshotAuthStatement(statement);
  if (/[;#]|--|\/\*|\*\//.test(text)) throw new Error(refusal);
  if (/\b(?:UNION|STRAIGHT_JOIN|TABLE|LATERAL)\b/i.test(text)) throw new Error(refusal);
  const selects = text.match(/\bSELECT\b/gi)?.length ?? 0;
  if (selects > 1 || (selects === 1 && /\b(?:INTO|VALUES)\b/i.test(text))) throw new Error(refusal);
  if (!permittedQueries.has(authQueryFingerprint(text))) throw new Error(refusal);
}

function snapshotAuthValues(sql: string, embedded: unknown, direct: unknown) {
  if (direct !== undefined && embedded !== undefined) throw new Error(refusal);
  const raw: unknown = direct === undefined ? embedded : direct;
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype)
    throw new Error(refusal);
  const length = ownDataValue(raw, "length");
  const fingerprint = authQueryFingerprint(sql);
  const arity = fingerprint.match(/\?/g)?.length ?? 0;
  if (typeof length !== "number" || length !== arity || Reflect.ownKeys(raw).length !== length + 1)
    throw new Error(refusal);
  const values: Array<string | number | bigint | boolean | null | Date | Buffer> = [];
  for (let index = 0; index < length; index++) {
    const value = ownDataValue(raw, index);
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      typeof value === "bigint" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      values.push(value);
    } else if (value instanceof Date && Number.isFinite(Date.prototype.getTime.call(value))) {
      values.push(new Date(Date.prototype.getTime.call(value)));
    } else if (Buffer.isBuffer(value)) {
      values.push(Buffer.from(value));
    } else {
      throw new Error(refusal);
    }
  }
  if (values.length !== arity) throw new Error(refusal);
  if (fingerprint === AUTH_QUERY_FINGERPRINTS.verifyUser && values[0] !== values[2])
    throw new Error(refusal);
  return values;
}

function snapshotActiveAuthQuery(statement: unknown, direct: unknown) {
  requireConstrainedAuth();
  const snapshot = snapshotAuthStatement(statement);
  assertAuthStatement(snapshot.sql);
  return {
    options: snapshot.options,
    values: snapshotAuthValues(snapshot.sql, snapshot.embedded, direct),
  };
}

type AuthPoolPurpose = "request" | "deferred-token";

// A cached Drizzle adapter retains its original pool. Enforce the phase at
// every use, not just at construction, so deferred reads cannot contend with
// foreground eligibility and foreground requests cannot borrow deferred work.
function assertAuthPoolPhase(purpose: AuthPoolPurpose) {
  if (isLoginOnlyDeferredExecution() !== (purpose === "deferred-token"))
    throw new Error("Auth pool cannot cross the acknowledgment boundary");
}

function guardAuthConnection<T extends mysql.Connection | mysql.Pool>(
  connection: T,
  purpose: AuthPoolPurpose,
): T {
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (purpose === "request" && isLoginOnlyDeferredExecution()) assertAuthPoolPhase(purpose);
      if (property === "query") {
        return (...args: Parameters<typeof target.query>) => {
          assertAuthPoolPhase(purpose);
          const snapshot = snapshotActiveAuthQuery(args[0], args[1]);
          return target.query(snapshot.options, snapshot.values);
        };
      }
      if (property === "execute") {
        return (...args: Parameters<typeof target.execute>) => {
          assertAuthPoolPhase(purpose);
          const snapshot = snapshotActiveAuthQuery(args[0], args[1]);
          return target.execute(snapshot.options, snapshot.values);
        };
      }
      if (property === "getConnection" && "getConnection" in target) {
        return async () => {
          assertAuthPoolPhase(purpose);
          return guardAuthConnection(await target.getConnection(), purpose);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

export function getAuthMysqlPool(
  purpose: "request" | "deferred-token" = isLoginOnlyDeferredExecution()
    ? "deferred-token"
    : "request",
) {
  requireConstrainedAuth();
  if (purpose === "request" && isLoginOnlyDeferredExecution()) assertAuthPoolPhase(purpose);
  const cached = purpose === "deferred-token" ? deferredTokenPool : pool;
  if (cached) return cached;
  const raw = getEnv("AUTH_DATABASE_URL");
  if (!raw) throw new Error("Beta auth requires AUTH_DATABASE_URL");
  try {
    assertDatabaseUrlForRuntime(raw);
  } catch {
    // Never include a malformed credential-bearing URL or transport error.
    throw new Error("Beta auth database is not approved for this runtime");
  }
  const authPool = mysql.createPool({
    ...mysqlConnectionOptionsFromUrl(raw),
    // PlanetScale/Vitess supported tablet target; credentials still bind the
    // approved branch. Do not inherit a replica/default target for auth.
    ...(isLoginOnlyCanary() && getEggheadRuntime() === "production"
      ? { database: "@primary" }
      : {}),
    // Deferred transactions cannot exhaust the request eligibility pool.
    // Same principal, primary target and statement guard; no broader writer.
    ...(purpose === "deferred-token" ? { connectionLimit: 2 } : {}),
    // An aborted caller may release admission before an in-flight SELECT
    // finishes. Bound both driver waiting queues so aborts cannot grow them
    // without limit. Overflow is refused through the existing private signals.
    ...(isLoginOnlyCanary() ? { queueLimit: 50 } : {}),
    multipleStatements: false,
    ...(isLoginOnlyCanary() ? { timezone: "Z" } : {}),
  });
  // Drizzle decodes timestamps as UTC; the SQL session must agree, even when
  // MySQL's global default is non-UTC. mysql2 queues this before borrower work.
  // PromisePool's event typing incorrectly describes a promise connection;
  // the exposed underlying pool emits the actual callback-based connection.
  if (isLoginOnlyCanary()) {
    authPool.pool.on("connection", (connection) => {
      connection.query("SET time_zone = '+00:00'", (error) => {
        if (error) connection.destroy();
      });
    });
  }
  const guarded = guardAuthConnection(authPool, purpose);
  if (purpose === "deferred-token") deferredTokenPool = guarded;
  else pool = guarded;
  return guarded;
}
