import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { erasureSuppression } from "@/db/erasure-suppression";

/** Only the explicitly requested Auth.js link may honour an account lift. */
export const isSuppressedAccountAccess = createSuppressionCheck({
  purpose: "access",
  key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
  contains: async (hmac) => {
    const rows = await db
      .select({ hmac: erasureSuppression.hmac })
      .from(erasureSuppression)
      .where(
        and(
          eq(erasureSuppression.hmac, hmac),
          isNull(erasureSuppression.liftedAt),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },
});

export const isSuppressedRecipient = createSuppressionCheck({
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
