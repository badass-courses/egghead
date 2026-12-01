import mysql from "mysql2/promise";
import { AUTH_QUERY_FINGERPRINTS, authQueryFingerprint } from "./auth-query-fingerprints";

import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { getEnv } from "../env";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "./local-docker";

let pool: mysql.Pool | undefined;
const refusal = "Refusing a statement outside the beta auth capability";
const permittedQueries = new Set<string>(Object.values(AUTH_QUERY_FINGERPRINTS));

/** Exact prepared-query capability, never an attempt to parse arbitrary SQL. */
export function assertAuthStatement(statement: unknown) {
  const text =
    typeof statement === "string"
      ? statement
      : typeof statement === "object" &&
          statement !== null &&
          "sql" in statement &&
          typeof statement.sql === "string"
        ? statement.sql
        : "";
  if (/[;#]|--|\/\*|\*\//.test(text)) throw new Error(refusal);
  if (/\b(?:UNION|STRAIGHT_JOIN|TABLE|LATERAL)\b/i.test(text)) throw new Error(refusal);
  const selects = text.match(/\bSELECT\b/gi)?.length ?? 0;
  if (selects > 1 || (selects === 1 && /\b(?:INTO|VALUES)\b/i.test(text))) throw new Error(refusal);
  if (!permittedQueries.has(authQueryFingerprint(text))) throw new Error(refusal);
}

function assertAuthValues(statement: unknown, direct: unknown) {
  const embedded =
    typeof statement === "object" && statement !== null && "values" in statement
      ? statement.values
      : undefined;
  if (direct !== undefined && embedded !== undefined) throw new Error(refusal);
  const raw: unknown = direct === undefined ? embedded : direct;
  if (!Array.isArray(raw)) throw new Error(refusal);
  const values: unknown[] = raw;
  if (
    !values.every(
      (value) =>
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        typeof value === "bigint" ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (value instanceof Date && Number.isFinite(value.getTime())) ||
        Buffer.isBuffer(value),
    )
  )
    throw new Error(refusal);
  const sql =
    typeof statement === "string"
      ? statement
      : typeof statement === "object" &&
          statement !== null &&
          "sql" in statement &&
          typeof statement.sql === "string"
        ? statement.sql
        : "";
  const fingerprint = authQueryFingerprint(sql);
  if (values.length !== (fingerprint.match(/\?/g)?.length ?? 0)) throw new Error(refusal);
  if (fingerprint === AUTH_QUERY_FINGERPRINTS.verifyUser && values[0] !== values[2])
    throw new Error(refusal);
}

function assertActiveAuthStatement(statement: unknown, values: unknown) {
  if (!isBetaAuthEnabled()) throw new Error("Beta auth writer is disabled");
  requireBetaAuthSuppressionKey();
  assertAuthStatement(statement);
  assertAuthValues(statement, values);
}

function guardAuthConnection<T extends mysql.Connection | mysql.Pool>(connection: T): T {
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (property === "query") {
        return (...args: Parameters<typeof target.query>) => {
          assertActiveAuthStatement(args[0], args[1]);
          return target.query(...args);
        };
      }
      if (property === "execute") {
        return (...args: Parameters<typeof target.execute>) => {
          assertActiveAuthStatement(args[0], args[1]);
          return target.execute(...args);
        };
      }
      if (property === "getConnection" && "getConnection" in target) {
        return async () => guardAuthConnection(await target.getConnection());
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

export function getAuthMysqlPool() {
  if (!isBetaAuthEnabled()) throw new Error("Beta auth writer is disabled");
  requireBetaAuthSuppressionKey();
  if (pool) return pool;
  const raw = getEnv("AUTH_DATABASE_URL");
  if (!raw) throw new Error("Beta auth requires AUTH_DATABASE_URL");
  try {
    assertDatabaseUrlForRuntime(raw);
  } catch {
    // Never include a malformed credential-bearing URL or transport error.
    throw new Error("Beta auth database is not approved for this runtime");
  }
  pool = guardAuthConnection(
    mysql.createPool({
      ...mysqlConnectionOptionsFromUrl(raw),
      multipleStatements: false,
    }),
  );
  return pool;
}
