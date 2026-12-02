import { guardVerificationToken } from "@egghead/core/erasure-verification";
import { guardEmailOperation } from "@egghead/core/erasure-identity";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";

import { getEggheadMysqlPool } from "./local-docker";
import { getAuthMysqlPool } from "./auth-database";
import { isBetaAuthEnabled } from "../coursebuilder/auth-capability";
import { mysqlTable } from "./mysql-table";
import * as schema from "./schema";

type CourseBuilderAuthAdapter = ReturnType<typeof mySqlDrizzleAdapter>;
type EggheadDatabase = MySql2Database<typeof schema>;

let adapter: CourseBuilderAuthAdapter | null = null;
let database: EggheadDatabase | null = null;
const blockRegistration = () => process.env["EGGHEAD_ERASURE_BLOCK_REGISTRATION"] === "true";
const keyConfigured = () => Boolean(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);

export function getEggheadDatabase() {
  if (database) {
    return database;
  }

  database = drizzle(getEggheadMysqlPool(), { mode: "default", schema });

  return database;
}

function createGuardedAdapter(targetDatabase: EggheadDatabase, requestedSignIn = false) {
  const unguarded = mySqlDrizzleAdapter(targetDatabase, mysqlTable);
  const check = runtimeSuppressionCheck("identity");
  const tokenCheck = runtimeSuppressionCheck(requestedSignIn ? "send" : "marketing");
  const createToken = unguarded.createVerificationToken?.bind(unguarded);
  if (!createToken) throw new Error("Erasure mail guard requires the verification token adapter");
  return {
    ...unguarded,
    createVerificationToken: guardVerificationToken(tokenCheck, createToken),
    findOrCreateUser: guardEmailOperation(
      check,
      unguarded.findOrCreateUser.bind(unguarded),
      blockRegistration,
      keyConfigured,
    ),
    ...(unguarded.getUserByEmail
      ? {
          getUserByEmail: guardEmailOperation(
            check,
            unguarded.getUserByEmail.bind(unguarded),
            blockRegistration,
            keyConfigured,
          ),
        }
      : {}),
  };
}

export function getCourseBuilderAdapter() {
  adapter ??= createGuardedAdapter(getEggheadDatabase());
  return adapter;
}

let signInAdapter: CourseBuilderAuthAdapter | undefined;

/** Only Auth.js and its requested-link provider get account-lift token permission. */
export function getSignInCourseBuilderAdapter() {
  signInAdapter ??= createGuardedAdapter(getEggheadDatabase(), true);
  return signInAdapter;
}

let authAdapter: CourseBuilderAuthAdapter | undefined;

/** Only the opted-in beta auth facade receives this separately guarded writer. */
export function getAuthCourseBuilderAdapter() {
  if (!isBetaAuthEnabled()) return getCourseBuilderAdapter();
  authAdapter ??= createGuardedAdapter(drizzle(getAuthMysqlPool(), { mode: "default", schema }));
  return authAdapter;
}
