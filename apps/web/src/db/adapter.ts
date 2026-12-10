import { guardVerificationToken } from "@egghead/core/erasure-verification";
import { guardEmailOperation } from "@egghead/core/erasure-identity";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
// Load the narrow transport overload for every TS entry, including root scripts.
import type { AuthDrizzleTransport } from "./auth-drizzle-transport";

import { getEggheadMysqlPool } from "./local-docker";
import { getAuthMysqlPool, type AuthSqlPool } from "./auth-database";
import {
  isConstrainedAuthEnabled,
  isLoginOnlyCanary,
  requireConstrainedAuth,
} from "../coursebuilder/login-only-canary";
import { mysqlTable } from "./mysql-table";
import * as schema from "./schema";

type CourseBuilderAuthAdapter = ReturnType<typeof mySqlDrizzleAdapter>;
type EggheadDatabase = MySql2Database<typeof schema>;

let adapter: CourseBuilderAuthAdapter | null = null;
let database: EggheadDatabase | null = null;
const blockRegistration = () => process.env["EGGHEAD_ERASURE_BLOCK_REGISTRATION"] === "true";

export function getEggheadDatabase() {
  if (database) {
    return database;
  }

  database = drizzle(getEggheadMysqlPool(), { mode: "default", schema });

  return database;
}

function createGuardedAdapter(targetDatabase: EggheadDatabase) {
  const unguarded = mySqlDrizzleAdapter(targetDatabase, mysqlTable);
  const check = runtimeSuppressionCheck("send");
  const createToken = unguarded.createVerificationToken?.bind(unguarded);
  if (!createToken) throw new Error("Erasure mail guard requires the verification token adapter");
  return {
    ...unguarded,
    createVerificationToken: guardVerificationToken(check, createToken),
    findOrCreateUser: guardEmailOperation(
      check,
      unguarded.findOrCreateUser.bind(unguarded),
      blockRegistration,
    ),
    ...(unguarded.getUserByEmail
      ? {
          getUserByEmail: guardEmailOperation(
            check,
            unguarded.getUserByEmail.bind(unguarded),
            blockRegistration,
          ),
        }
      : {}),
  };
}

export function getCourseBuilderAdapter() {
  adapter ??= createGuardedAdapter(getEggheadDatabase());
  return adapter;
}

let authAdapter: CourseBuilderAuthAdapter | undefined;
let eligibilityAdapter: CourseBuilderAuthAdapter | undefined;
// auth-drizzle-transport.d.ts documents the installed driver's overly broad
// constructor type. No raw handle or unsafe assertion crosses this boundary.
export function createAuthDatabase(client: AuthDrizzleTransport) {
  return drizzle(client, { mode: "default", schema });
}

export function createLoginOnlyEligibilityLookup(client: AuthSqlPool) {
  const target = mySqlDrizzleAdapter(createAuthDatabase(client), mysqlTable);
  if (!target.getUserByEmail) throw new Error("Auth identity lookup is unavailable");
  return target.getUserByEmail.bind(target);
}

/** Raw exact identity lookup only for the canary's fixed three-read eligibility
 * sequence. Its caller must perform BOTH authoritative suppression reads before
 * accepting the result; the generic guarded lookup can short-circuit too early.
 */
export async function getAuthUserForLoginOnlyEligibility(email: string) {
  requireConstrainedAuth();
  if (!isLoginOnlyCanary()) throw new Error("Login-only identity capability is disabled");
  // Request-only facade. Deferred work receives a separately built lookup.
  const target = (eligibilityAdapter ??= mySqlDrizzleAdapter(
    createAuthDatabase(getAuthMysqlPool("request")),
    mysqlTable,
  ));
  if (!target.getUserByEmail) throw new Error("Auth identity lookup is unavailable");
  return target.getUserByEmail(email);
}

/** Only opted-in constrained auth facades receive this separately guarded writer. */
export function getAuthCourseBuilderAdapter() {
  if (!isConstrainedAuthEnabled()) return getCourseBuilderAdapter();
  authAdapter ??= createGuardedAdapter(createAuthDatabase(getAuthMysqlPool("request")));
  return authAdapter;
}
