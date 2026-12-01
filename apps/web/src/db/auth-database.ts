import mysql from "mysql2/promise";

import { isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";
import { getEnv } from "../env";
import { assertDatabaseUrlForRuntime, mysqlConnectionOptionsFromUrl } from "./local-docker";

let pool: mysql.Pool | undefined;
const refusal = "Refusing a statement outside the beta auth capability";
const readableTables = new Set([
  "egghead_user",
  "egghead_account",
  "egghead_session",
  "egghead_verificationtoken",
  "egghead_erasuresuppression",
]);

function assertAuthSelect(text: string) {
  const from = text.search(/\bFROM\b/i);
  if (from < 0 || /\b(?:UNION|INTO)\b/i.test(text)) throw new Error(refusal);
  // MySQL permits whitespace/newlines around a qualification dot. Fold that
  // whitespace before matching so `schema` . `table` cannot masquerade as a
  // bare approved table. Qualified references are outside this grammar.
  const tail = text.slice(from).replace(/\s*\.\s*/g, ".");
  // The shipped auth readers use named FROM/JOIN tables, not comma joins or
  // computed table expressions. Refuse unknown shapes rather than widen reads.
  if (tail.includes(",")) throw new Error(refusal);
  const clauses = tail.match(/\b(?:FROM|JOIN)\b/gi) ?? [];
  const tables = [...tail.matchAll(/\b(?:FROM|JOIN)\s+`?([a-z0-9_]+)`?(?=\s|$)/gi)];
  if (
    tables.length !== clauses.length ||
    tables.some((table) => !readableTables.has((table[1] ?? "").toLowerCase()))
  )
    throw new Error(refusal);
}

/**
 * Narrow boundary for the published auth adapter's prepared SQL, not a general
 * SQL parser. Unknown statement shapes fail closed. mysql2 multipleStatements
 * is also disabled. No application/commerce adapter receives this connection.
 */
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
  if (/^\s*SELECT\b/i.test(text)) {
    assertAuthSelect(text);
    return;
  }
  const match =
    /^\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+`?(egghead_(?:User|Account|Session|VerificationToken))`?(?=\s|\()/i.exec(
      text,
    );
  if (!match) throw new Error(refusal);
  const operation = match[1]?.replace(/\s+/g, " ").toUpperCase();
  const table = match[2]?.toLowerCase();
  if (/\b(?:SELECT|JOIN|UNION|ON\s+DUPLICATE)\b/i.test(text)) throw new Error(refusal);
  if (operation === "INSERT INTO" && table !== "egghead_user") return;
  if (table === "egghead_session") return;
  if (operation === "DELETE FROM" && table === "egghead_verificationtoken") return;
  if (operation === "UPDATE" && table === "egghead_user") {
    const set = /\bSET\s+(.+?)\s+WHERE\b/is.exec(text)?.[1];
    if (
      set &&
      set
        .split(",")
        .every((assignment) => /^\s*`?(?:id|emailVerified)`?\s*=\s*\?\s*$/i.test(assignment))
    )
      return;
  }
  throw new Error(refusal);
}

function assertActiveAuthStatement(statement: unknown) {
  if (!isBetaAuthEnabled()) throw new Error("Beta auth writer is disabled");
  requireBetaAuthSuppressionKey();
  assertAuthStatement(statement);
}

function guardAuthConnection<T extends mysql.Connection | mysql.Pool>(connection: T): T {
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (property === "query") {
        return (...args: Parameters<typeof target.query>) => {
          assertActiveAuthStatement(args[0]);
          return target.query(...args);
        };
      }
      if (property === "execute") {
        return (...args: Parameters<typeof target.execute>) => {
          assertActiveAuthStatement(args[0]);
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
