import mysql from "mysql2/promise";
import { AUTH_QUERY_FINGERPRINTS, authQueryFingerprint } from "./auth-query-fingerprints";
import { oldAccountsBack } from "../signup/signin-link";

import { isLoginOnlyCanary, requireConstrainedAuth } from "../coursebuilder/login-only-canary";
import { getEggheadRuntime } from "../runtime";
import { getEnv } from "../env";
import { closeNow } from "./close-connection";
import { createPool } from "./create-pool";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "./local-docker";

import {
  assertLoginOnlyRequestPhase,
  isLoginOnlyDeferredExecution,
} from "../coursebuilder/login-only-deferred-work";

let pool: AuthSqlPool | undefined;
let deferredTokenPool: AuthSqlPool | undefined;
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

export type AuthSqlConnection = Pick<
  mysql.PoolConnection,
  "query" | "execute" | "beginTransaction" | "commit" | "rollback" | "release" | "destroy"
>;
export type AuthSqlPool = Pick<mysql.Pool, "query" | "execute" | "end"> & {
  getConnection: () => Promise<AuthSqlConnection>;
  readonly pool: AuthSqlPool;
  /**
   * Run `work` on a connection of its own, for `limitMs` at most, the wait for that connection
   * included. Then the caller gets an AuthTimeLimitError, the connection is closed for good and
   * its place is free. A statement that was on its way may still have happened.
   *
   * `work` has to wait for every statement it sends, also after one has failed. Otherwise the
   * connection goes back to the pool with a statement still running, and the next one waits.
   */
  within: <T>(limitMs: number, work: (client: AuthStatements) => Promise<T>) => Promise<T>;
};
/** What `work` may do. Each statement goes through the same checks as on the pool. */
export type AuthStatements = Pick<AuthSqlConnection, "query" | "execute">;

/** Carries nothing about the statement or its values. */
export class AuthTimeLimitError extends Error {
  constructor() {
    super("The auth database took too long");
    this.name = "AuthTimeLimitError";
  }
}

// Positive request authority, never "not deferred". Missing ALS is not proof
// of a request. Pool selection is explicit and does not consult this guard.
function assertAuthPoolPhase(purpose: AuthPoolPurpose) {
  if (!isLoginOnlyCanary()) return;
  if (purpose === "request") assertLoginOnlyRequestPhase();
  else if (!isLoginOnlyDeferredExecution())
    throw new Error("Auth pool cannot cross the acknowledgment boundary");
}

function guardQueries(
  connection: Pick<mysql.Connection, "query" | "execute">,
  assertPhase: () => void,
) {
  return {
    query: new Proxy(connection.query, {
      apply(_method, _receiver, args) {
        assertPhase();
        const snapshot = snapshotActiveAuthQuery(args[0], args[1]);
        return connection.query(snapshot.options, snapshot.values).then((result) => {
          assertPhase();
          return result;
        });
      },
    }),
    execute: new Proxy(connection.execute, {
      apply(_method, _receiver, args) {
        assertPhase();
        const snapshot = snapshotActiveAuthQuery(args[0], args[1]);
        return connection.execute(snapshot.options, snapshot.values).then((result) => {
          assertPhase();
          return result;
        });
      },
    }),
  };
}

// Plain frozen allowlisted facades: no raw object is a Proxy target, property,
// prototype, descriptor or method result. Even .pool aliases the safe facade.
function guardAuthPool(raw: mysql.Pool, purpose: AuthPoolPurpose): AuthSqlPool {
  const assertPhase = () => assertAuthPoolPhase(purpose);
  const facade: AuthSqlPool = {
    ...guardQueries(raw, assertPhase),
    get pool() {
      return facade;
    },
    end: () => {
      assertPhase();
      return raw.end();
    },
    async getConnection() {
      assertPhase();
      const requestAuthority =
        purpose === "request" && isLoginOnlyCanary() ? assertLoginOnlyRequestPhase() : undefined;
      let lease: "leased" | "released" = "leased";
      const assertLease = () => {
        if (lease !== "leased") throw new Error("Auth connection lease is closed");
        assertPhase();
        requestAuthority?.();
        requireConstrainedAuth();
      };
      const connection = await raw.getConnection();
      try {
        assertLease();
      } catch (error) {
        connection.release();
        throw error;
      }
      return Object.freeze({
        ...guardQueries(connection, assertLease),
        beginTransaction: () => {
          assertLease();
          return connection.beginTransaction();
        },
        commit: () => {
          assertLease();
          return connection.commit();
        },
        // Roll back only our still-owned lease even if abort revoked request
        // authority; otherwise cancellation could return an open transaction.
        rollback: () => {
          if (lease !== "leased") throw new Error("Auth connection lease is closed");
          return connection.rollback();
        },
        // Releasing is safe even after cancellation; it never performs SQL.
        release: () => {
          if (lease === "leased") {
            lease = "released";
            connection.release();
          }
        },
        // Closes the connection for good. It counts as released.
        destroy: () => {
          if (lease === "leased") {
            lease = "released";
            closeNow(connection);
          }
        },
      });
    },
    async within(limitMs, work) {
      const late = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          late.abort();
          reject(new AuthTimeLimitError());
        }, limitMs);
      });
      const run = async () => {
        const connection = await facade.getConnection();
        try {
          // It came too late: back it goes, unused.
          late.signal.throwIfAborted();
          late.signal.addEventListener("abort", connection.destroy, { once: true });
          return await work({ query: connection.query, execute: connection.execute });
        } finally {
          // After `destroy` this does nothing.
          connection.release();
        }
      };
      try {
        return await Promise.race([run(), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
  return Object.freeze(facade);
}

export function getAuthMysqlPool(purpose: AuthPoolPurpose = "request") {
  requireConstrainedAuth();
  assertAuthPoolPhase(purpose);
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
  const options = {
    ...mysqlConnectionOptionsFromUrl(raw),
    // PlanetScale/Vitess supported tablet target; credentials still bind the
    // approved branch. Do not inherit a replica/default target for auth.
    ...(isLoginOnlyCanary() && getEggheadRuntime() === "production"
      ? { database: "@primary" }
      : {}),
    // Deferred transactions cannot exhaust the request eligibility pool.
    // Same principal, primary target and statement guard; no broader writer.
    // One for each place in login-only-deferred-queue.ts: two for members, and one for an
    // old account that may come back, while that is on.
    ...(purpose === "deferred-token" ? { connectionLimit: oldAccountsBack() ? 3 : 2 } : {}),
    // An aborted caller may release admission before an in-flight SELECT
    // finishes. Bound both driver waiting queues so aborts cannot grow them
    // without limit. Overflow is refused through the existing private signals.
    ...(isLoginOnlyCanary() ? { queueLimit: 50 } : {}),
    multipleStatements: false,
    // Every pool, canary or not: a JS Date parameter is written as the UTC wall
    // clock, as the token readers decode it (server/login-only-token.ts).
    // Without this, mysql2 writes in the process's zone and a link or send
    // window is shifted by the offset off UTC. Drizzle writes strings itself.
    timezone: "Z",
  };
  const authPool = createPool(options, purpose === "deferred-token" ? "auth-deferred" : "auth");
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
  const guarded = guardAuthPool(authPool, purpose);
  if (purpose === "deferred-token") deferredTokenPool = guarded;
  else pool = guarded;
  return guarded;
}
