import { createSuppressionCheck, type SuppressionPurpose } from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { erasureSuppression } from "../db/erasure-suppression";
import { requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";

export function runtimeSuppressionCheck(purpose: SuppressionPurpose) {
  let snapshot: Promise<ReadonlySet<string>> | undefined;
  const check = createSuppressionCheck({
    purpose,
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac) => {
      const { getEggheadDatabase } = await import("../db/adapter");
      // Only bulk imports use a per-checker snapshot; requested links and
      // account operations always query the current lift state by HMAC.
      if (purpose === "import") {
        snapshot ??= getEggheadDatabase()
          .select({ hmac: erasureSuppression.hmac })
          .from(erasureSuppression)
          .then((rows) => new Set(rows.map((row) => row.hmac)));
        return (await snapshot).has(hmac);
      }
      const rows = await getEggheadDatabase()
        .select({ hmac: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(
          purpose === "send" || purpose === "identity"
            ? and(eq(erasureSuppression.hmac, hmac), isNull(erasureSuppression.liftedAt))
            : eq(erasureSuppression.hmac, hmac),
        )
        .limit(1);
      return rows.length > 0;
    },
  });
  return async (email: string) => {
    requireBetaAuthSuppressionKey();
    return check(email);
  };
}

/** Reuse the import's guarded target connection, not a second runtime pool. */
export function mysqlSuppressionLookup(db: Pick<Connection, "execute">) {
  let snapshot: Promise<ReadonlySet<string>> | undefined;
  const contains = async (hmac: string) => {
    // Source HMAC evidence is also fail-closed without the configured Rails key.
    if (!process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]) return true;
    snapshot ??= db
      .execute<Array<RowDataPacket & { hmac: string }>>(
        "SELECT hmac FROM egghead_ErasureSuppression",
      )
      .then(([rows]) => new Set(rows.map((row) => row.hmac)));
    return (await snapshot).has(hmac);
  };
  const check = createSuppressionCheck({
    purpose: "import",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains,
  });
  return { check, contains };
}

export function mysqlSuppressionCheck(db: Pick<Connection, "execute">) {
  return mysqlSuppressionLookup(db).check;
}
