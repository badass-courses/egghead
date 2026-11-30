import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { erasureSuppression } from "@/db/erasure-suppression";

export const isSuppressedRecipient = createSuppressionCheck({
  purpose: "send",
  key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
  contains: async (hmac) => {
    const rows = await db.select({ hmac: erasureSuppression.hmac }).from(erasureSuppression)
      .where(eq(erasureSuppression.hmac, hmac)).limit(1);
    return rows.length > 0;
  },
});
