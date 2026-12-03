import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { execFileSync } from "node:child_process";
import mysql from "mysql2/promise";
import { z } from "zod";
import { EGGHEAD_SUBSCRIPTION_ENTITLEMENT } from "../access";
import { IMPORTED_GRANT_SOURCE, type GrantBoundary } from "./policy";
import { readPayerEvidence } from "./payer-evidence";
import { mapInOrder } from "./in-order";

const rowSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  userId: z.string().nullable(),
  organizationId: z.string().nullable(),
  organizationMembershipId: z.string().nullable(),
  expiresAt: z.date().nullable(),
  deletedAt: z.date().nullable(),
  metadata: z.unknown(),
  membershipId: z.string().nullable(),
  membershipUserId: z.string().nullable(),
  membershipOrganizationId: z.string().nullable(),
  membershipFields: z.unknown(),
});
const railsRowSchema = z.object({
  sourceId: z.string(),
  stripeSubscriptionId: z.string().nullable(),
  status: z.string(),
  periodEnd: z.number().int().nullable(),
});
export type RailsGrantSnapshot = z.infer<typeof railsRowSchema>;

/** Offline tooling only. URL values never enter argv or output. Caller injects
 * independently provisioned SELECT-only credentials, not a runtime writer.
 */
export function snapshotMysqlOptions(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "mysql:" || !url.hostname.endsWith(".connect.psdb.cloud"))
    throw new Error("Snapshot requires approved TLS MySQL");
  url.searchParams.delete("sslaccept");
  url.searchParams.delete("ssl");
  return {
    uri: url.toString(),
    ssl: {
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    } satisfies mysql.SslOptions,
    timezone: "Z",
    multipleStatements: false,
  };
}
export async function readImportedGrants(
  raw: string,
  connect?: () => Promise<{
    execute(sql: string, values: string[]): Promise<unknown>;
    end(): Promise<void>;
  }>,
): Promise<GrantBoundary[]> {
  const options = snapshotMysqlOptions(raw);
  const db = connect ? await connect() : await mysql.createConnection(options);
  try {
    const [rows] = z
      .tuple([z.unknown(), z.unknown()])
      .parse(
        await db.execute(
          "SELECT e.id, e.sourceId, e.userId, e.organizationId, e.organizationMembershipId, e.expiresAt, e.deletedAt, e.metadata, m.id AS membershipId, m.userId AS membershipUserId, m.organizationId AS membershipOrganizationId, m.fields AS membershipFields FROM egghead_Entitlement e LEFT JOIN egghead_OrganizationMembership m ON m.id = e.organizationMembershipId WHERE BINARY e.sourceType = ? AND e.entitlementType = ?",
          [IMPORTED_GRANT_SOURCE, EGGHEAD_SUBSCRIPTION_ENTITLEMENT],
        ),
      );
    return await mapInOrder(z.array(rowSchema).parse(rows), async (row): Promise<GrantBoundary> => {
      const value: unknown =
        typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
      const metadata = z
        .object({
          quantity: z.number().int().nonnegative().optional(),
          bulk: z.boolean().optional(),
        })
        .parse(value ?? {});
      return {
        id: row.id,
        sourceId: row.sourceId,
        ...(isErasureSentinelUser(row.userId) || isErasureSentinelUser(row.membershipUserId)
          ? { erasureSentinel: true }
          : {}),
        beneficiary: JSON.stringify([row.userId, row.organizationId, row.organizationMembershipId]),
        organizationGrant:
          row.userId === null &&
          row.organizationMembershipId === null &&
          row.organizationId !== null,
        expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime() / 1000,
        deleted: row.deletedAt !== null,
        teamBilling: (metadata.quantity ?? 1) > 1 || metadata.bulk === true,
        payerEvidence: await readPayerEvidence(row, async () => ({
          id: row.membershipId,
          userId: row.membershipUserId,
          organizationId: row.membershipOrganizationId,
          fields: row.membershipFields,
        })),
      };
    });
  } finally {
    await db.end();
  }
}
export function readRailsGrantMapping(
  raw: string,
  certificate: string,
  sourceIds: readonly string[],
): RailsGrantSnapshot[] {
  const ids = [...new Set(sourceIds)].filter((source) => /^[1-9]\d*$/.test(source));
  if (!ids.length) return [];
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw new Error("Snapshot requires Postgres");
  // libpq does not expand a URI supplied only through PGDATABASE. Supply each
  // connection field through its dedicated environment variable, not argv.
  // Only validated decimal identifiers interpolate. No emails or arbitrary SQL.
  // Connection fields and password never enter argv.
  const sql = `BEGIN READ ONLY; SELECT json_build_object('sourceId', id::text, 'stripeSubscriptionId', stripe_subscription_id, 'status', status, 'periodEnd', current_period_end::bigint) FROM account_subscriptions WHERE id = ANY(ARRAY[${ids.join(",")} ]::bigint[]); COMMIT;`;
  const output = execFileSync(
    "psql",
    ["-X", "-A", "-t", "-q", "--no-password", "--set", "ON_ERROR_STOP=1"],
    {
      env: {
        ...process.env,
        PGHOST: url.hostname,
        PGPORT: url.port || "5432",
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
        PGSSLMODE: "verify-full",
        PGSSLROOTCERT: certificate,
        PGCONNECT_TIMEOUT: "10",
        PGOPTIONS: "-c default_transaction_read_only=on",
      },
      input: sql,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 60_000,
    },
  );
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => railsRowSchema.parse(JSON.parse(line)));
}
