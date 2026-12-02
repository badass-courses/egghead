import { guardVerificationToken } from "@egghead/core/erasure-verification";
import { guardEmailOperation } from "@egghead/core/erasure-identity";
import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import { erasureSuppression } from "./erasure-suppression";
import { stripeProvider } from "@/coursebuilder/stripe-provider";
import { mysqlTable } from "@/db/mysql-table";
import { env } from "@/env.mjs";
import { Client } from "@planetscale/database";
import { drizzle } from "drizzle-orm/planetscale-serverless";

import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";

import * as schema from "./schema";

export const db = drizzle(new Client({ url: env.DATABASE_URL }), { schema });

const unguardedCourseBuilderAdapter = mySqlDrizzleAdapter(
  db,
  mysqlTable,
  stripeProvider,
);

function suppressionCheck(purpose: "marketing" | "identity") {
  return createSuppressionCheck({
    purpose,
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      const rows = await db
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(
          purpose === "identity"
            ? and(
                eq(erasureSuppression.hmac, hmac),
                isNull(erasureSuppression.liftedAt),
              )
            : eq(erasureSuppression.hmac, hmac),
        )
        .limit(1);
      return rows.length > 0;
    },
  });
}

// Generic SDK mail never inherits a lift. A returned buyer's identity operation
// may use the account lift, but never the requested-link missing-key allowance.
const checkSdkMail = suppressionCheck("marketing");
const checkAccountIdentity = suppressionCheck("identity");
const createToken = unguardedCourseBuilderAdapter.createVerificationToken?.bind(
  unguardedCourseBuilderAdapter,
);
if (!createToken)
  throw new Error("Erasure mail guard requires the verification token adapter");
const blockRegistration = () =>
  process.env["EGGHEAD_ERASURE_BLOCK_REGISTRATION"] === "true";
const keyConfigured = () =>
  Boolean(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);

export const courseBuilderAdapter = {
  ...unguardedCourseBuilderAdapter,
  createVerificationToken: guardVerificationToken(checkSdkMail, createToken),
  findOrCreateUser: guardEmailOperation(
    checkAccountIdentity,
    unguardedCourseBuilderAdapter.findOrCreateUser.bind(
      unguardedCourseBuilderAdapter,
    ),
    blockRegistration,
    keyConfigured,
  ),
  ...(unguardedCourseBuilderAdapter.getUserByEmail
    ? {
        getUserByEmail: guardEmailOperation(
          checkAccountIdentity,
          unguardedCourseBuilderAdapter.getUserByEmail.bind(
            unguardedCourseBuilderAdapter,
          ),
          blockRegistration,
          keyConfigured,
        ),
      }
    : {}),
};
