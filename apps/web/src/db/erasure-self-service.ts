import { and, eq, gt, isNull, lte, ne, or } from "drizzle-orm";
import type { SelfServiceStore } from "../coursebuilder/erasure-self-service";
import { getEggheadDatabase } from "./adapter";
import { DO_NOT_CONTACT_SOURCE, erasureSuppression } from "./erasure-suppression";
import { verificationTokens } from "./schema";

/** The capability nonce never enters a URL, client response or log. Its claim
 * and verification-token insert share a transaction: a failed insert rolls the
 * claim back. A generic adapter has no access to this nonce or this writer.
 */
export function createMysqlSelfServiceStore(
  db: ReturnType<typeof getEggheadDatabase>,
): SelfServiceStore {
  return {
    reserve: async ({ hmac, nonce, at, expiresAt, rateLimitBefore }) => {
      const [result] = await db
        .update(erasureSuppression)
        .set({
          selfSignInRequestedAt: at,
          selfSignInExpiresAt: expiresAt,
          selfSignInNonce: nonce,
          selfSignInTokenHash: null,
        })
        .where(
          and(
            eq(erasureSuppression.hmac, hmac),
            isNull(erasureSuppression.liftedAt),
            or(
              isNull(erasureSuppression.selfSignInRequestedAt),
              lte(erasureSuppression.selfSignInRequestedAt, rateLimitBefore),
            ),
          ),
        );
      if (result.affectedRows === 1) return "reserved";
      const active = await db
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(and(eq(erasureSuppression.hmac, hmac), isNull(erasureSuppression.liftedAt)))
        .limit(1);
      return active.length ? "limited" : "not_suppressed";
    },
    createToken: ({ hmac, nonce, at, token }) =>
      db.transaction(async (tx) => {
        const [result] = await tx
          .update(erasureSuppression)
          .set({ selfSignInTokenHash: token.token })
          .where(
            and(
              eq(erasureSuppression.hmac, hmac),
              isNull(erasureSuppression.liftedAt),
              eq(erasureSuppression.selfSignInNonce, nonce),
              isNull(erasureSuppression.selfSignInTokenHash),
              // Strict expiry: at the boundary the allowance is no longer usable.
              // SQL compares against the same injected UTC clock used for the quota.
              gt(erasureSuppression.selfSignInExpiresAt, at),
            ),
          );
        if (result.affectedRows !== 1) throw new Error("Sign-in allowance unavailable");
        await tx.insert(verificationTokens).values(token);
        return token;
      }),
    lift: async ({ hmac, at }) => {
      const [result] = await db
        .update(erasureSuppression)
        .set({ liftedAt: at, liftedSource: "self sign-in" })
        .where(
          and(
            eq(erasureSuppression.hmac, hmac),
            isNull(erasureSuppression.liftedAt),
            ne(erasureSuppression.source, DO_NOT_CONTACT_SOURCE),
          ),
        );
      return result.affectedRows === 1;
    },
  };
}
