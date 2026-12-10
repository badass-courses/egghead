import {
  guardSdkVerificationToken,
  guardVerificationToken,
} from "@egghead/core/erasure-verification";
import { guardEmailOperation } from "@egghead/core/erasure-identity";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";

import { getEggheadMysqlPool } from "./local-docker";
import { getAuthMysqlPool } from "./auth-database";
import { isConstrainedAuthEnabled } from "../coursebuilder/login-only-canary";
import { mysqlTable } from "./mysql-table";
import * as schema from "./schema";

type CourseBuilderAuthAdapter = ReturnType<typeof mySqlDrizzleAdapter>;
type EggheadDatabase = MySql2Database<typeof schema>;

let adapter: CourseBuilderAuthAdapter | null = null;
let contentAdapterRaw: CourseBuilderAuthAdapter | undefined;
let database: EggheadDatabase | null = null;
const blockRegistration = () => process.env["EGGHEAD_ERASURE_BLOCK_REGISTRATION"] === "true";

export function getEggheadDatabase() {
  if (database) {
    return database;
  }

  database = drizzle(getEggheadMysqlPool(), { mode: "default", schema });

  return database;
}

function createGuardedAdapter(
  unguarded: CourseBuilderAuthAdapter,
  purpose: "access" | "send" = "send",
) {
  const check = runtimeSuppressionCheck(purpose);
  const createToken = unguarded.createVerificationToken?.bind(unguarded);
  if (!createToken) throw new Error("Erasure mail guard requires the verification token adapter");
  const lookup = unguarded.getUserByEmail?.bind(unguarded);
  if (!lookup) throw new Error("Erasure mail guard requires the recipient lookup adapter");
  return {
    ...unguarded,
    createVerificationToken:
      purpose === "send"
        ? guardSdkVerificationToken({ check, lookup, operation: createToken })
        : guardVerificationToken(check, createToken),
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
  contentAdapterRaw ??= mySqlDrizzleAdapter(getEggheadDatabase(), mysqlTable);
  adapter ??= createGuardedAdapter(contentAdapterRaw);
  return adapter;
}

let authAdapter: CourseBuilderAuthAdapter | undefined;

/** Only opted-in constrained auth facades receive this separately guarded writer. */
export function getAuthCourseBuilderAdapter() {
  if (!authAdapter) {
    const raw = isConstrainedAuthEnabled()
      ? mySqlDrizzleAdapter(drizzle(getAuthMysqlPool(), { mode: "default", schema }), mysqlTable)
      : (contentAdapterRaw ??= mySqlDrizzleAdapter(getEggheadDatabase(), mysqlTable));
    authAdapter = createGuardedAdapter(raw, "access");
  }
  return authAdapter;
}
