import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import mysql from "mysql2/promise";
import { createHash } from "node:crypto";
import { z } from "zod";
import { EGGHEAD_SUBSCRIPTION_ENTITLEMENT } from "../access";
import { IMPORTED_GRANT_SOURCE, type GrantBoundary } from "./policy";
import {
  assertGrantResolution,
  GrantMissingRefusal,
  GrantIdentityDrift,
  grantResolutionReceipt,
  type GrantStore,
  type GrantTransaction,
  type ParkedInspection,
} from "./store";
import { mapInOrder } from "./in-order";
import { readParkedFault } from "./parked-fault";
import {
  verifyGrantSchema,
  invalidateGrantSchema,
  GrantSchemaMissing,
  GrantStoreUnavailable,
} from "./schema";
import { readPayerEvidence, type PayerEvidence } from "./payer-evidence";

export interface GrantConnection {
  execute(sql: string, values: (string | number | null)[]): Promise<unknown>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  end(): Promise<void>;
}
const duplicate = z.object({ code: z.literal("ER_DUP_ENTRY") });
const mappings = z.tuple([
  z.array(z.object({ sourceId: z.string().regex(/^[1-9]\d*$/) })),
  z.unknown(),
]);
const receiptRows = z.tuple([
  z.array(
    z.object({
      stripeEventId: z.string(),
      parked: z.unknown().optional(),
      parkedReason: z.string().nullable().optional(),
      resolvedEventId: z.string().nullable().optional(),
    }),
  ),
  z.unknown(),
]);
async function indexUnknownParked(db: GrantConnection, eventId: string) {
  try {
    await db.execute(
      "INSERT /*vt+ QUERY_TIMEOUT_MS=2000 */ INTO GrantEventParked (stripeEventId, parkedAt, reason) SELECT stripeEventId, observedAt, ? FROM GrantEventReceipt WHERE stripeEventId = ?",
      ["receipt_shape_unknown", eventId],
    );
  } catch (error) {
    // A racing reader may already have indexed it. Never require UPDATE rights
    // or touch an existing append-only row; other failures must still fail.
    if (!duplicate.safeParse(error).success) throw error;
  }
}
async function duplicateReceipt(db: GrantConnection, row: z.infer<typeof receiptRows>[0][number]) {
  if (row.resolvedEventId) return { status: "duplicate" as const };
  const parked = readParkedFault(row.parked, Boolean(row.parkedReason));
  if (parked?.reason === "receipt_shape_unknown" && !row.parkedReason)
    await indexUnknownParked(db, row.stripeEventId);
  return { status: "duplicate" as const, ...(parked ? { parked } : {}) };
}
const inspectionRows = z.tuple([
  z.array(
    z.object({
      stripeEventId: z.string(),
      observedAt: z.coerce.number(),
      parked: z.unknown(),
      parkedReason: z.string().nullable().optional(),
      parkedAt: z.coerce.number().nullable().optional(),
      resolvedAt: z.coerce.number().nullable(),
      operator: z.string().nullable(),
    }),
  ),
  z.unknown(),
]);
function inspectReceipt(raw: unknown): ParkedInspection | null {
  const row = inspectionRows.parse(raw)[0][0];
  if (!row) return null;
  const parked = readParkedFault(row.parked, Boolean(row.parkedReason));
  return !parked
    ? null
    : {
        eventId: row.stripeEventId,
        observedAt: row.observedAt,
        parked,
        index: row.parkedReason
          ? { reason: row.parkedReason, parkedAt: row.parkedAt ?? row.observedAt }
          : null,
        resolution:
          row.resolvedAt !== null && row.operator !== null
            ? { resolvedAt: row.resolvedAt, operator: row.operator }
            : null,
      };
}
const changed = z.tuple([z.object({ affectedRows: z.number().int() }), z.unknown()]);
const date = z.date().nullable();
const grantRow = z.object({
  id: z.string(),
  sourceId: z.string(),
  userId: z.string().nullable(),
  organizationId: z.string().nullable(),
  organizationMembershipId: z.string().nullable(),
  expiresAt: date,
  deletedAt: date,
  metadata: z.unknown(),
});
const rows = z.tuple([z.array(grantRow), z.unknown()]);
const previewRows = z.tuple([
  z.array(
    grantRow.extend({
      membershipId: z.string().nullable(),
      membershipUserId: z.string().nullable(),
      membershipOrganizationId: z.string().nullable(),
      membershipFields: z.unknown(),
    }),
  ),
  z.unknown(),
]);

const membershipRows = z.tuple([
  z.array(
    z.object({
      id: z.string(),
      userId: z.string(),
      organizationId: z.string(),
      fields: z.unknown(),
    }),
  ),
  z.unknown(),
]);

const customerMappings = z.tuple([
  z.array(z.object({ id: z.string(), customerId: z.string(), userId: z.string().nullable() })),
  z.unknown(),
]);
async function readMembers(db: GrantConnection, wanted: string[], lock: "" | " FOR SHARE") {
  if (!wanted.length) return [];
  return membershipRows.parse(
    await db.execute(
      `SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ id, userId, organizationId, fields FROM egghead_OrganizationMembership WHERE id IN (${wanted.map(() => "?").join(",")})${lock}`,
      wanted,
    ),
  )[0];
}
async function sentinelCustomers(db: GrantConnection, customerIds: string[], lock: boolean) {
  const ids = [...new Set(customerIds)].toSorted();
  if (!ids.length) return [];
  const discovered = customerMappings.parse(
    await db.execute(
      `SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ id, identifier AS customerId, userId FROM egghead_MerchantCustomer WHERE identifier IN (${ids.map(() => "?").join(",")}) ORDER BY id`,
      ids,
    ),
  )[0];
  // Discover without locking, then lock ONLY mapping primary rows in id order.
  // No JOIN in a locking query: login's User row can never join this lock set.
  const selected = lock
    ? (
        await mapInOrder(
          discovered.map((row) => row.id).toSorted(),
          async (id) =>
            customerMappings.parse(
              await db.execute(
                "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ id, identifier AS customerId, userId FROM egghead_MerchantCustomer WHERE id = ? FOR UPDATE",
                [id],
              ),
            )[0],
        )
      ).flat()
    : discovered;
  // The authoritative current read locks only discovered primary keys.
  // Compare identifiers/cardinality; never lock an absent identifier gap.
  const rediscovered = selected;
  const changedCustomer = ids.find(
    (id) =>
      JSON.stringify(
        discovered
          .filter((row) => row.customerId === id)
          .map((row) => row.id)
          .toSorted(),
      ) !==
      JSON.stringify(
        rediscovered
          .filter((row) => row.customerId === id)
          .map((row) => row.id)
          .toSorted(),
      ),
  );
  if (changedCustomer) throw new GrantIdentityDrift(changedCustomer);
  // Lock errors are not identity results: let them roll back and redeliver.
  const userIds = [...new Set(selected.flatMap((row) => (row.userId ? [row.userId] : [])))];
  const users = userIds.length
    ? z
        .tuple([z.array(z.object({ id: z.string(), email: z.string().nullable() })), z.unknown()])
        .parse(
          await db.execute(
            `SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ id, email FROM egghead_User WHERE id IN (${userIds.map(() => "?").join(",")})`,
            userIds,
          ),
        )[0]
    : [];
  const emails = new Map(users.map((user) => [user.id, user.email]));
  return selected
    .filter(
      (row) =>
        ids.includes(row.customerId) &&
        isErasureSentinelUser({
          id: row.userId,
          email: row.userId ? (emails.get(row.userId) ?? null) : null,
        }),
    )
    .map((row) => row.customerId);
}

function importedTeam(raw: unknown) {
  const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  const metadata = z
    .object({ quantity: z.number().int().nonnegative().optional(), bulk: z.boolean().optional() })
    .parse(value ?? {});
  return (metadata.quantity ?? 1) > 1 || metadata.bulk === true;
}

export function grantDatabaseOptions(raw: string, username: string, database: string) {
  const url = new URL(raw);
  const user = decodeURIComponent(url.username);
  const local = ["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test");
  if (
    url.protocol !== "mysql:" ||
    !user ||
    user !== username ||
    !database ||
    decodeURIComponent(url.pathname.slice(1)) !== database ||
    (!local && !url.hostname.endsWith(".connect.psdb.cloud"))
  )
    throw new Error("Grant writer database identity not approved");
  url.searchParams.delete("sslaccept");
  url.searchParams.delete("ssl");
  return {
    uri: url.toString(),
    timezone: "Z",
    dateStrings: false,
    multipleStatements: false,
    ...(local
      ? {}
      : {
          ssl: {
            rejectUnauthorized: true,
            verifyIdentity: true,
            minVersion: "TLSv1.2",
          } satisfies mysql.SslOptions,
        }),
  };
}

export function assertSameGrantDatabase(reader: string, writer: string) {
  const read = new URL(reader),
    write = new URL(writer);
  if (
    read.hostname !== write.hostname ||
    (read.port || "3306") !== (write.port || "3306") ||
    decodeURIComponent(read.pathname) !== decodeURIComponent(write.pathname)
  )
    throw new Error("Grant mapping reader and writer database mismatch");
}

/** Atomic state chart: absent -> transaction(claimed -> locked -> refreshed ->
 * applied -> receipted) -> complete. Crash/failure anywhere in transaction ->
 * absent. Duplicate waits for that transaction, then observes complete. No
 * committed lease, owner flag, recovery DELETE or partial entitlement write.
 */
export function createMysqlGrantStore(
  raw: string,
  username: string,
  database: string,
  connect?: () => Promise<GrantConnection>,
): GrantStore {
  const options = grantDatabaseOptions(raw, username, database);
  const schemaKey = createHash("sha256")
    .update(JSON.stringify([raw, username, database]))
    .digest("hex");
  const connection = connect ?? (() => mysql.createConnection(options));
  const parkingHealth = async () => {
    const db = await connection();
    try {
      await verifyGrantSchema(db, schemaKey);
      const count = z
        .tuple([
          z.array(
            z.object({
              n: z.coerce.number().int().nonnegative(),
              configMissingKey: z.coerce.number().int().nonnegative(),
            }),
          ),
          z.unknown(),
        ])
        .parse(
          await db.execute(
            "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ COUNT(*) AS n, COALESCE(SUM(p.reason = 'config_missing_key'), 0) AS configMissingKey FROM GrantEventParked p LEFT JOIN GrantEventResolution x ON x.stripeEventId = p.stripeEventId WHERE x.stripeEventId IS NULL",
            [],
          ),
        )[0][0];
      if (!count) throw new Error("Grant parking health unavailable");
      return { unresolved: count.n, configMissingKey: count.configMissingKey };
    } catch (error) {
      invalidateGrantSchema(schemaKey);
      throw error;
    } finally {
      await db.end();
    }
  };
  return {
    async withEventConnection(run) {
      const db = await connection();
      const borrowed: GrantConnection = {
        execute: (sql, values) => db.execute(sql, values),
        beginTransaction: () => db.beginTransaction(),
        commit: () => db.commit(),
        rollback: () => db.rollback(),
        end: async () => {},
      };
      try {
        return await run(createMysqlGrantStore(raw, username, database, async () => borrowed));
      } finally {
        await db.end();
      }
    },
    async configurationPending(from, to) {
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to)
        throw new Error("Invalid recovery window");
      const db = await connection();
      try {
        await verifyGrantSchema(db, schemaKey);
        return z
          .tuple([z.array(z.object({ stripeEventId: z.string() })), z.unknown()])
          .parse(
            await db.execute(
              "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ p.stripeEventId FROM GrantEventParked p LEFT JOIN GrantEventResolution x ON x.stripeEventId = p.stripeEventId WHERE p.reason = ? AND p.parkedAt >= ? AND p.parkedAt < ? AND x.stripeEventId IS NULL ORDER BY p.stripeEventId",
              ["config_missing_key", from * 1000, to * 1000],
            ),
          )[0]
          .map((row) => row.stripeEventId);
      } catch (error) {
        invalidateGrantSchema(schemaKey);
        throw error;
      } finally {
        await db.end();
      }
    },
    parkingHealth,
    async inspectParked(eventId) {
      const db = await connection();
      try {
        await verifyGrantSchema(db, schemaKey);
        const inspected = inspectReceipt(
          await db.execute(
            "SELECT r.stripeEventId, r.observedAt, JSON_EXTRACT(r.receipt, '$.parked') AS parked, p.reason AS parkedReason, p.parkedAt AS parkedAt, x.resolvedAt, x.operator FROM GrantEventReceipt r LEFT JOIN GrantEventParked p ON p.stripeEventId = r.stripeEventId LEFT JOIN GrantEventResolution x ON x.stripeEventId = r.stripeEventId WHERE r.stripeEventId = ?",
            [eventId],
          ),
        );
        if (inspected?.parked.reason === "receipt_shape_unknown" && !inspected.index) {
          await indexUnknownParked(db, eventId);
          return {
            ...inspected,
            index: { reason: "receipt_shape_unknown", parkedAt: inspected.observedAt },
          };
        }
        return inspected;
      } catch (error) {
        invalidateGrantSchema(schemaKey);
        throw error;
      } finally {
        await db.end();
      }
    },
    async unresolvedParkedCount() {
      return (await parkingHealth()).unresolved;
    },
    async process(eventId, work, prepare, resolution) {
      try {
        const db = await connection();
        try {
          await verifyGrantSchema(db, schemaKey);
          await db.execute("SET time_zone = '+00:00'", []);
          if (prepare) {
            // Read-only duplicate probe avoids provider work on delivered events.
            // The transactional unique claim remains the authority for races.
            if (!resolution) {
              const existing = receiptRows.parse(
                await db.execute(
                  "SELECT r.stripeEventId, JSON_EXTRACT(r.receipt, '$.parked') AS parked, p.reason AS parkedReason, p.parkedAt AS parkedAt, x.stripeEventId AS resolvedEventId FROM GrantEventReceipt r LEFT JOIN GrantEventParked p ON p.stripeEventId = r.stripeEventId LEFT JOIN GrantEventResolution x ON x.stripeEventId = r.stripeEventId WHERE r.stripeEventId = ?",
                  [eventId],
                ),
              );
              const completed = existing[0][0];
              if (completed) {
                if (completed.stripeEventId !== eventId)
                  throw new Error("Grant receipt identity mismatch");
                return await duplicateReceipt(db, completed);
              }
            }
            await prepare({
              sentinelCustomers: async (ids) => sentinelCustomers(db, ids, false),
              mappings: async (id) =>
                mappings
                  .parse(
                    await db.execute(
                      "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ?",
                      [id],
                    ),
                  )[0]
                  .map((row) => row.sourceId),
              readGrants: async (sources) => {
                const ids = [...new Set(sources)];
                const grouped = new Map<string, GrantBoundary[]>(ids.map((id) => [id, []]));
                if (!ids.length) return grouped;
                if (ids.some((id) => !/^[1-9]\d*$/.test(id)))
                  throw new Error("Invalid preflight source id");
                const selected = previewRows.parse(
                  await db.execute(
                    `SELECT e.id, e.sourceId, e.userId, e.organizationId, e.organizationMembershipId, e.expiresAt, e.deletedAt, e.metadata, m.id AS membershipId, m.userId AS membershipUserId, m.organizationId AS membershipOrganizationId, m.fields AS membershipFields FROM egghead_Entitlement e LEFT JOIN egghead_OrganizationMembership m ON m.id = e.organizationMembershipId WHERE BINARY e.sourceType = ? AND e.entitlementType = ? AND e.sourceId IN (${ids.map(() => "?").join(",")})`,
                    [IMPORTED_GRANT_SOURCE, EGGHEAD_SUBSCRIPTION_ENTITLEMENT, ...ids],
                  ),
                )[0];
                await mapInOrder(selected, async (row) => {
                  const target = grouped.get(row.sourceId);
                  if (!target) throw new Error("Preflight source mismatch");
                  target.push({
                    ...(isErasureSentinelUser(row.userId) ||
                    isErasureSentinelUser(row.membershipUserId)
                      ? { erasureSentinel: true }
                      : {}),
                    id: row.id,
                    sourceId: row.sourceId,
                    beneficiary: JSON.stringify([
                      row.userId,
                      row.organizationId,
                      row.organizationMembershipId,
                    ]),
                    expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime() / 1000,
                    deleted: row.deletedAt !== null,
                    organizationGrant:
                      row.userId === null &&
                      row.organizationMembershipId === null &&
                      row.organizationId !== null,
                    teamBilling: importedTeam(row.metadata),
                    payerEvidence: await readPayerEvidence(row, async () => ({
                      id: row.membershipId,
                      userId: row.membershipUserId,
                      organizationId: row.membershipOrganizationId,
                      fields: row.membershipFields,
                    })),
                  });
                });
                return grouped;
              },
            });
          }
          await db.beginTransaction();
          const startedAt = Date.now();
          let originalParked: ParkedInspection["parked"] | undefined;
          try {
            if (resolution) {
              const claim = receiptRows.parse(
                await db.execute(
                  "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ stripeEventId FROM GrantEventClaim WHERE stripeEventId = ? FOR UPDATE",
                  [eventId],
                ),
              );
              const original = inspectReceipt(
                await db.execute(
                  "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ r.stripeEventId, r.observedAt, JSON_EXTRACT(r.receipt, '$.parked') AS parked, p.reason AS parkedReason, p.parkedAt AS parkedAt, NULL AS resolvedAt, NULL AS operator FROM GrantEventReceipt r LEFT JOIN GrantEventParked p ON p.stripeEventId = r.stripeEventId WHERE r.stripeEventId = ? FOR UPDATE",
                  [eventId],
                ),
              );
              if (claim[0][0]?.stripeEventId !== eventId || original?.eventId !== eventId)
                throw new Error("No parked event to reconcile");
              originalParked = original.parked;
              if (
                resolution.kind === "config_recovery" &&
                original.index?.reason !== "config_missing_key"
              )
                throw new Error("Automatic recovery requires original configuration parking");
              const resolved = receiptRows.parse(
                await db.execute(
                  "SELECT stripeEventId FROM GrantEventResolution WHERE stripeEventId = ?",
                  [eventId],
                ),
              );
              if (resolved[0][0]) {
                await db.rollback();
                return { status: "duplicate" as const };
              }
            } else
              try {
                await db.execute(
                  "INSERT /*vt+ QUERY_TIMEOUT_MS=2000 */ INTO GrantEventClaim (stripeEventId) VALUES (?)",
                  [eventId],
                );
              } catch (error) {
                if (!duplicate.safeParse(error).success) throw error;
                const existing = receiptRows.parse(
                  await db.execute(
                    "SELECT r.stripeEventId, JSON_EXTRACT(r.receipt, '$.parked') AS parked, p.reason AS parkedReason, p.parkedAt AS parkedAt, x.stripeEventId AS resolvedEventId FROM GrantEventReceipt r LEFT JOIN GrantEventParked p ON p.stripeEventId = r.stripeEventId LEFT JOIN GrantEventResolution x ON x.stripeEventId = r.stripeEventId WHERE r.stripeEventId = ?",
                    [eventId],
                  ),
                );
                const completed = existing[0][0];
                if (!completed || completed.stripeEventId !== eventId) throw error;
                await db.rollback();
                return await duplicateReceipt(db, completed);
              }
            const locked = new Map<string, GrantBoundary>();
            const lockedRows = new Map<string, z.infer<typeof grantRow>>();
            const transaction: GrantTransaction = {
              sentinelCustomers: async (ids) => sentinelCustomers(db, ids, true),
              mappings: async (id) =>
                mappings
                  .parse(
                    await db.execute(
                      "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ?",
                      [id],
                    ),
                  )[0]
                  .map((row) => row.sourceId),
              lockGrants: async (sources) => {
                const result = new Map<string, GrantBoundary[]>();
                const selectedRows: z.infer<typeof rows>[0] = [];
                await mapInOrder([...new Set(sources)].toSorted(), async (source) => {
                  result.set(source, []);
                  if (!/^[1-9]\d*$/.test(source)) throw new Error("Invalid grant source id");
                  const selected = rows.parse(
                    await db.execute(
                      "SELECT /*vt+ QUERY_TIMEOUT_MS=2000 */ id, sourceId, userId, organizationId, organizationMembershipId, expiresAt, deletedAt, metadata FROM egghead_Entitlement WHERE sourceType = ? AND sourceId = ? AND BINARY sourceType = ? AND BINARY sourceId = ? AND entitlementType = ? ORDER BY id FOR UPDATE",
                      [
                        IMPORTED_GRANT_SOURCE,
                        source,
                        IMPORTED_GRANT_SOURCE,
                        source,
                        EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
                      ],
                    ),
                  );
                  if (selected[0].some((row) => row.sourceId !== source))
                    throw new Error("Grant mapping mismatch");
                  selectedRows.push(...selected[0]);
                });
                const ids = [
                  ...new Set(
                    selectedRows
                      .filter((row) => row.deletedAt === null)
                      .flatMap((row) =>
                        row.organizationMembershipId ? [row.organizationMembershipId] : [],
                      ),
                  ),
                ];
                const byMembership = new Map(
                  (await readMembers(db, ids, "")).map((member) => [member.id, member]),
                );
                // The grants above are the latest rows, but this plain read sees the
                // snapshot from before the wait for their locks. A membership that came
                // with a new grant is missing from it, so its owner would count as
                // "unknown". Only a locking read sees it. Not for every row: a team
                // change locks memberships before grants, and could deadlock with this.
                const unseen = ids.filter((id) => !byMembership.has(id));
                for (const member of await readMembers(db, unseen, " FOR SHARE"))
                  byMembership.set(member.id, member);
                const grants = await mapInOrder(
                  selectedRows,
                  async (row): Promise<GrantBoundary> => ({
                    id: row.id,
                    sourceId: row.sourceId,
                    ...(isErasureSentinelUser(row.userId) ||
                    isErasureSentinelUser(
                      row.organizationMembershipId
                        ? byMembership.get(row.organizationMembershipId)?.userId
                        : null,
                    )
                      ? { erasureSentinel: true }
                      : {}),
                    beneficiary: JSON.stringify([
                      row.userId,
                      row.organizationId,
                      row.organizationMembershipId,
                    ]),
                    expiresAt: row.expiresAt === null ? null : row.expiresAt.getTime() / 1000,
                    deleted: row.deletedAt !== null,
                    organizationGrant:
                      row.userId === null &&
                      row.organizationMembershipId === null &&
                      row.organizationId !== null,
                    teamBilling: importedTeam(row.metadata),
                    payerEvidence:
                      row.deletedAt !== null
                        ? "unknown"
                        : await readPayerEvidence(row, async (id) => byMembership.get(id)),
                  }),
                );
                for (const row of selectedRows) lockedRows.set(row.id, row);
                for (const grant of grants) {
                  const sourceRows = result.get(grant.sourceId);
                  if (!sourceRows) throw new Error("Grant mapping mismatch");
                  locked.set(grant.id, grant);
                  sourceRows.push(grant);
                }
                return result;
              },
              latestPayers: async (grants) => {
                const asked = grants.map((grant) => {
                  const row = lockedRows.get(grant.id);
                  if (!row || locked.get(grant.id) !== grant)
                    throw new Error("Payer read without matching locked row");
                  return row;
                });
                const ids = asked.flatMap((row) =>
                  row.organizationMembershipId ? [row.organizationMembershipId] : [],
                );
                const latest = new Map(
                  (await readMembers(db, [...new Set(ids)].toSorted(), " FOR SHARE")).map(
                    (member) => [member.id, member],
                  ),
                );
                return new Map<string, PayerEvidence>(
                  await mapInOrder(
                    asked,
                    async (row): Promise<[string, PayerEvidence]> => [
                      row.id,
                      await readPayerEvidence(row, async (id) => latest.get(id)),
                    ],
                  ),
                );
              },
              update: async (grant, expiresAt) => {
                if (
                  Date.now() - startedAt > 15_000 ||
                  locked.get(grant.id) !== grant ||
                  grant.deleted ||
                  !Number.isFinite(expiresAt) ||
                  expiresAt <= 0 ||
                  expiresAt >= 2147483648
                )
                  throw new Error("Invalid locked grant update");
                const updated = changed.parse(
                  await db.execute(
                    "UPDATE egghead_Entitlement SET expiresAt = FROM_UNIXTIME(?), updatedAt = UTC_TIMESTAMP(3) WHERE id = ? AND BINARY sourceType = ? AND BINARY sourceId = ? AND entitlementType = ? AND deletedAt IS NULL",
                    [
                      expiresAt,
                      grant.id,
                      IMPORTED_GRANT_SOURCE,
                      grant.sourceId,
                      EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
                    ],
                  ),
                );
                if (updated[0].affectedRows !== 1)
                  throw new Error("Grant update did not match locked row");
              },
            };
            const receipt = await work(transaction);
            if (Date.now() - startedAt > 15_000)
              throw new Error("Grant transaction deadline exceeded");
            if (receipt.eventId !== eventId) throw new Error("Grant receipt event mismatch");
            if (resolution?.kind === "config_recovery" && receipt.parked) {
              await db.rollback();
              return { status: "duplicate" as const, parked: receipt.parked };
            }
            if (resolution) {
              assertGrantResolution(receipt, resolution.operator);
              await db.execute(
                "INSERT /*vt+ QUERY_TIMEOUT_MS=2000 */ INTO GrantEventResolution (stripeEventId, resolvedAt, operator, receipt) VALUES (?, ?, ?, ?)",
                [
                  eventId,
                  receipt.observedAt,
                  resolution.operator,
                  JSON.stringify(grantResolutionReceipt(receipt, originalParked, resolution)),
                ],
              );
            } else
              await db.execute(
                "INSERT INTO GrantEventReceipt (stripeEventId, observedAt, receipt) VALUES (?, ?, ?)",
                [eventId, receipt.observedAt, JSON.stringify(receipt)],
              );
            if (!resolution && receipt.parked)
              await db.execute(
                "INSERT /*vt+ QUERY_TIMEOUT_MS=2000 */ INTO GrantEventParked (stripeEventId, parkedAt, reason) VALUES (?, ?, ?)",
                [eventId, receipt.observedAt, receipt.parked.reason],
              );
            await db.commit();
            return { status: "complete" as const, receipt };
          } catch (error) {
            await db.rollback();
            throw error;
          }
        } finally {
          await db.end();
        }
      } catch (error) {
        invalidateGrantSchema(schemaKey);
        // Preserve the closed, privacy-safe support refusal after rollback.
        // SQL/provider failures still expose no underlying storage details.
        if (
          error instanceof GrantMissingRefusal ||
          error instanceof GrantSchemaMissing ||
          error instanceof GrantStoreUnavailable
        )
          throw error;
        throw new Error("Grant writer store unavailable", { cause: error });
      }
    },
  };
}
