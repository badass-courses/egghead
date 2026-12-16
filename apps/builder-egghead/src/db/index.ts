import { guardSdkVerificationToken } from "@egghead/core/erasure-verification";
import { guardEmailOperation } from "@egghead/core/erasure-identity";
import { exactVerificationToken } from "@egghead/core/email-identity";
import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { and, eq } from "drizzle-orm";
import { erasureSuppression } from "./erasure-suppression";
import { stripeProvider } from "@/coursebuilder/stripe-provider";
import { mysqlTable } from "@/db/mysql-table";
import { env } from "@/env.mjs";
import { Client } from "@planetscale/database";
import { drizzle } from "drizzle-orm/planetscale-serverless";

import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";

import * as schema from "./schema";

export const db = drizzle(
  new Client({
    url: env.DATABASE_URL,
  }),
  { schema },
);

// The published MySQL subpath accepts the real schema-aware PlanetScale client;
// the legacy root factory's narrower generic required an unsafe erased type.
const unguardedCourseBuilderAdapter = mySqlDrizzleAdapter(
  db,
  mysqlTable,
  stripeProvider,
);

const checkIdentitySuppression = createSuppressionCheck({
  purpose: "send",
  key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
  contains: async (hmac) => {
    const rows = await db
      .select({ hmac: erasureSuppression.hmac })
      .from(erasureSuppression)
      .where(eq(erasureSuppression.hmac, hmac))
      .limit(1);
    return rows.length > 0;
  },
});

const createToken = unguardedCourseBuilderAdapter.createVerificationToken?.bind(
  unguardedCourseBuilderAdapter,
);
if (!createToken)
  throw new Error("Erasure mail guard requires the verification token adapter");
const recipientLookup = unguardedCourseBuilderAdapter.getUserByEmail?.bind(
  unguardedCourseBuilderAdapter,
);
if (!recipientLookup)
  throw new Error("Erasure mail guard requires the recipient lookup adapter");
const blockRegistration = () =>
  process.env["EGGHEAD_ERASURE_BLOCK_REGISTRATION"] === "true";

const useToken = unguardedCourseBuilderAdapter.useVerificationToken?.bind(
  unguardedCourseBuilderAdapter,
);

/**
 * Stored identifiers the database matches for a token pair, read only: the
 * adapter's own full-row token read, without its delete.
 */
const peekTokenIdentifiers = async ({
  identifier,
  token,
}: {
  identifier: string;
  token: string;
}) =>
  (
    await db
      .select()
      .from(schema.verificationTokens)
      .where(
        and(
          eq(schema.verificationTokens.identifier, identifier),
          eq(schema.verificationTokens.token, token),
        ),
      )
  ).map((row) => row.identifier);

export const courseBuilderAdapter = {
  ...unguardedCourseBuilderAdapter,
  // The token row matches accent-insensitively in SQL; answer only exactly.
  ...(useToken
    ? { useVerificationToken: exactVerificationToken(peekTokenIdentifiers, useToken) }
    : {}),
  createVerificationToken: guardSdkVerificationToken({
    check: checkIdentitySuppression,
    lookup: recipientLookup,
    operation: createToken,
  }),
  findOrCreateUser: guardEmailOperation(
    checkIdentitySuppression,
    unguardedCourseBuilderAdapter.findOrCreateUser.bind(
      unguardedCourseBuilderAdapter,
    ),
    blockRegistration,
  ),
  ...(unguardedCourseBuilderAdapter.getUserByEmail
    ? {
        getUserByEmail: guardEmailOperation(
          checkIdentitySuppression,
          unguardedCourseBuilderAdapter.getUserByEmail.bind(
            unguardedCourseBuilderAdapter,
          ),
          blockRegistration,
        ),
      }
    : {}),
};
