import {
  createSuppressionCheck,
  suppressionSnapshotContains,
  type SourceRecordCreatedAt,
  type SuppressionPurpose,
} from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { erasureSuppression, suppressionLiftUtc } from "../db/erasure-suppression";
import { requireBetaAuthSuppressionKey } from "../coursebuilder/auth-capability";

export function runtimeSuppressionCheck(purpose: SuppressionPurpose) {
  let snapshot: Promise<ReturnType<typeof suppressionSnapshotContains>> | undefined;
  const check = createSuppressionCheck({
    purpose,
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains: async (hmac, sourceCreatedAt) => {
      const { getEggheadDatabase } = await import("../db/adapter");
      // Only bulk imports use a per-checker snapshot; requested links and
      // account operations always query the current lift state by HMAC.
      if (purpose === "import") {
        snapshot ??= getEggheadDatabase()
          .select({ hmac: erasureSuppression.hmac, liftedAt: suppressionLiftUtc })
          .from(erasureSuppression)
          .then((rows) => suppressionSnapshotContains(rows));
        return (await snapshot)(hmac, sourceCreatedAt);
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
  return async (email: string, sourceCreatedAt?: SourceRecordCreatedAt) => {
    requireBetaAuthSuppressionKey();
    return check(email, sourceCreatedAt);
  };
}

/** Reuse the import's guarded target connection, not a second runtime pool. */
export function mysqlSuppressionLookup(db: Pick<Connection, "execute">) {
  let snapshot: Promise<ReturnType<typeof suppressionSnapshotContains>> | undefined;
  const load = async () => {
    const [rows] = await db.execute<
      Array<RowDataPacket & { hmac: string; liftEpoch: string | number | null }>
    >("SELECT hmac, UNIX_TIMESTAMP(liftedAt) AS liftEpoch FROM egghead_ErasureSuppression");
    return suppressionSnapshotContains(
      rows.map((row) => ({
        hmac: row.hmac,
        liftedAt: row.liftEpoch === null ? null : new Date(Number(row.liftEpoch) * 1000),
      })),
    );
  };
  const contains = async (hmac: string, sourceCreatedAt?: SourceRecordCreatedAt) => {
    // Source HMAC evidence is also fail-closed without the configured Rails key.
    if (!process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]) return true;
    snapshot ??= load();
    return (await snapshot)(hmac, sourceCreatedAt);
  };
  const check = createSuppressionCheck({
    purpose: "import",
    digestCache: "batch",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    contains,
  });
  return { check, contains };
}

export function mysqlSuppressionCheck(db: Pick<Connection, "execute">) {
  return mysqlSuppressionLookup(db).check;
}
