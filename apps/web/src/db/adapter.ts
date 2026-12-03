import "../coursebuilder/privacy-logger";
import {
  guardRequestedVerificationToken,
  guardVerificationToken,
} from "@egghead/core/erasure-verification";
import {
  guardEmailOperation,
  requestedEmailLookup,
  requestedEmailCandidateLookup,
} from "@egghead/core/erasure-identity";
import { eq } from "drizzle-orm";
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
  const permission = runtimeSuppressionCheck(requestedSignIn ? "send" : "marketing");
  const existing = unguarded.getUserByEmail?.bind(unguarded);
  if (!existing) throw new Error("Requested email requires existing-user lookup");
  const ordinary = guardEmailOperation(check, existing, blockRegistration, keyConfigured);
  const getUserByEmail = requestedSignIn
    ? requestedEmailLookup({
        keyConfigured,
        ordinary,
        existing: requestedEmailCandidateLookup(async (email) =>
          targetDatabase.select().from(schema.users).where(eq(schema.users.email, email)),
        ),
      })
    : ordinary;
  const tokenCheck = async (email: string) => {
    if (await permission(email)) return true;
    const target = await getUserByEmail(email);
    if (requestedSignIn && !keyConfigured() && !target) return true;
    // A keyed SDK NFC alias must not hide the stored recipient's tombstone.
    return target ? permission(target.email) : false;
  };
  const createToken = unguarded.createVerificationToken?.bind(unguarded);
  if (!createToken) throw new Error("Erasure mail guard requires the verification token adapter");
  return {
    ...unguarded,
    ...(requestedSignIn && unguarded.createUser
      ? {
          createUser: async (input: Parameters<NonNullable<typeof unguarded.createUser>>[0]) => {
            if (!keyConfigured()) {
              console.warn("erasure_suppression: requested_link_new_user_refused count=1");
              throw new Error("Existing account required for degraded requested email");
            }
            const create = unguarded.createUser?.bind(unguarded);
            if (!create) throw new Error("Auth identity creator unavailable");
            return create(input);
          },
        }
      : {}),
    createVerificationToken: requestedSignIn
      ? guardRequestedVerificationToken(tokenCheck, createToken)
      : guardVerificationToken(tokenCheck, createToken),
    ...(requestedSignIn && unguarded.linkAccount
      ? {
          linkAccount: async (input: Parameters<NonNullable<typeof unguarded.linkAccount>>[0]) => {
            if (!keyConfigured()) {
              console.warn("erasure_suppression: missing_key_new_link_refused count=1");
              throw new Error("Existing provider link required for degraded authentication");
            }
            const link = unguarded.linkAccount?.bind(unguarded);
            if (!link) throw new Error("Auth account linker unavailable");
            return link(input);
          },
        }
      : {}),
    findOrCreateUser: guardEmailOperation(
      check,
      unguarded.findOrCreateUser.bind(unguarded),
      blockRegistration,
      keyConfigured,
    ),
    getUserByEmail,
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
