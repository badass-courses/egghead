import mysql from "mysql2/promise";
import { z } from "zod";
import {
  bridgeGrantSchema,
  bridgeMembershipSchema,
  bridgeUserSchema,
  bridgeHash,
  hmacSchema,
  type BridgeGrant,
  type BridgeSnapshot,
} from "./access-bridge-model";
import type { BridgeStore } from "./access-bridge-apply";
import { adoptedTeam, type HandedOverTeam } from "./handed-over";

export interface BridgeDb {
  execute(sql: string, values?: (string | number | null)[]): Promise<unknown>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}
const rows = z.tuple([z.array(z.record(z.string(), z.unknown())), z.unknown()]);
const changed = z.tuple([z.object({ affectedRows: z.literal(1) }), z.unknown()]);
const json = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : value),
  z.record(z.string(), z.unknown()),
);
const date = z.preprocess(
  (value) =>
    typeof value === "string"
      ? new Date(`${value.replace(" ", "T")}Z`.replace(/ZZ$/, "Z")).toISOString()
      : value,
  z.iso.datetime().nullable(),
);
const dbGrant = bridgeGrantSchema.extend({ expiresAt: date, deletedAt: date, metadata: json });
const dbMembership = bridgeMembershipSchema.extend({ fields: json });
export async function bridgeRows(
  db: BridgeDb,
  sql: string,
  values: (string | number | null)[] = [],
) {
  return rows.parse(await db.execute(sql, values))[0];
}
const sqlTime = (at: string) => new Date(at).toISOString().slice(0, 23).replace("T", " ");
const grantColumns =
  "id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt, deletedAt";
// Same canonical positive decimal string as the grant writer's map boundary.
// Never trim, lowercase, parseInt or otherwise repair an ownership identifier.
const mappedSourceId = z.string().regex(/^[1-9]\d*$/);
const suppressionColumns = "hmac, liftedAt, railsReturnedAt, railsReturnedUserId, reErasedAt";
const suppressionState = z.object({
  hmac: hmacSchema,
  liftedAt: date,
  railsReturnedAt: date,
  reErasedAt: date,
  railsReturnedUserId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .nullable(),
});
function accountLifts(states: Record<string, unknown>[]) {
  return z
    .array(suppressionState)
    .parse(states)
    .flatMap((row) =>
      row.liftedAt !== null && row.railsReturnedAt !== null && row.railsReturnedUserId !== null
        ? [
            {
              hmac: row.hmac,
              liftedAt: row.liftedAt,
              railsReturnedAt: row.railsReturnedAt,
              railsReturnedUserId: row.railsReturnedUserId,
              reErasedAt: row.reErasedAt,
            },
          ]
        : [],
    );
}
const userColumns = "id, email, legacyRailsUserId";
const membershipColumns = "id, organizationId, userId, role, fields";
const tables = {
  users: "egghead_User",
  memberships: "egghead_OrganizationMembership",
  entitlements: "egghead_Entitlement",
  organizations: "egghead_Organization",
  suppression: "egghead_ErasureSuppression",
  map: "GrantSubscriptionMap",
  subscriptions: "egghead_Subscription",
} as const;
async function pages(
  db: BridgeDb,
  table: string,
  columns: string,
  primary = "id",
  only: string | null = null,
) {
  const all: Record<string, unknown>[] = [];
  const readPage = async (after: string): Promise<Record<string, unknown>[]> => {
    const page = await bridgeRows(
      db,
      `SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ ${columns} FROM ${table} WHERE ${primary} > ?${only === null ? "" : ` AND ${only}`} ORDER BY ${primary} LIMIT 500`,
      [after],
    );
    all.push(...page);
    if (page.length < 500) return all;
    const next = z.string().parse(page.at(-1)?.[primary]);
    if (next === after) throw new Error("bridge paging did not advance");
    return readPage(next);
  };
  return readPage("");
}
/**
 * Teams CourseBuilder adopted, read exactly as the import reads them: a marker
 * that doesn't parse refuses the run. A plain read: a batch never writes here.
 */
async function readHandedOver(db: BridgeDb): Promise<HandedOverTeam[]> {
  const marked = await pages(
    db,
    tables.subscriptions,
    "id, organizationId, fields",
    "id",
    "(JSON_EXTRACT(fields, '$.handover') IS NOT NULL OR JSON_TYPE(fields) = 'STRING')",
  );
  return marked.flatMap((row) => {
    const team = adoptedTeam(row["fields"], z.string().nullable().parse(row["organizationId"]));
    return team ? [team] : [];
  });
}
export async function readBridgeSnapshot(
  db: BridgeDb,
  writerEnabled: boolean,
): Promise<BridgeSnapshot> {
  // Fixed SELECTs only. Caller supplies a read-only transaction for a coherent plan/alarm.
  const suppression = await pages(db, tables.suppression, suppressionColumns, "hmac");
  const mappings = await pages(db, tables.map, "sourceId", "sourceId");
  return {
    suppressionHmacs: suppression.map((row) => hmacSchema.parse(row["hmac"])),
    accountLifts: accountLifts(suppression),
    mappedSourceIds: mappings.map((row) => mappedSourceId.parse(row["sourceId"])),
    handedOver: await readHandedOver(db),
    writerEnabled,
    users: z.array(bridgeUserSchema).parse(await pages(db, tables.users, userColumns)),
    entitlements: z.array(dbGrant).parse(await pages(db, tables.entitlements, grantColumns)),
    memberships: z
      .array(dbMembership)
      .parse(await pages(db, tables.memberships, membershipColumns)),
    organizationIds: (await pages(db, tables.organizations, "id")).map((row) =>
      z.string().parse(row["id"]),
    ),
  };
}
async function selectIds(db: BridgeDb, table: string, columns: string, ids: string[]) {
  if (!ids.length) return [];
  return bridgeRows(
    db,
    `SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ ${columns} FROM ${table} WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id FOR UPDATE`,
    ids,
  );
}
async function readGrant(db: BridgeDb, id: string): Promise<BridgeGrant | null> {
  const found = await selectIds(db, tables.entitlements, grantColumns, [id]);
  if (found.length > 1) throw new Error("bridge duplicate grant identity");
  return found[0] ? dbGrant.parse(found[0]) : null;
}
export function bridgeMysqlStore(
  db: BridgeDb,
  writerEnabled: boolean,
  options: { lockSuppression?: boolean } = {},
): BridgeStore {
  return {
    async transaction(work) {
      await db.beginTransaction();
      try {
        const result = await work({
          async snapshot(ops) {
            const orgs = [
              ...new Set(
                ops.flatMap((op) =>
                  [
                    op.after.organizationId,
                    op.before?.organizationId,
                    op.after.metadata["bridgeOrganizationId"],
                  ].filter((id): id is string => typeof id === "string"),
                ),
              ),
            ].toSorted();
            const memberIds = [
              ...new Set(
                ops.flatMap((op) =>
                  op.after.organizationMembershipId ? [op.after.organizationMembershipId] : [],
                ),
              ),
            ].toSorted();
            // Lock the entire relevant roster, not just the beneficiary: any
            // excluded/nonpaying flagged peer makes an old shared row unsafe.
            const membershipRows =
              memberIds.length || orgs.length
                ? await bridgeRows(
                    db,
                    `SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ ${membershipColumns} FROM egghead_OrganizationMembership WHERE id IN (${memberIds.length ? memberIds.map(() => "?").join(",") : "NULL"}) OR organizationId IN (${orgs.length ? orgs.map(() => "?").join(",") : "NULL"}) ORDER BY id FOR UPDATE`,
                    [...memberIds, ...orgs],
                  )
                : [];
            const memberships = z.array(dbMembership).parse(membershipRows);
            const userIds = [
              ...new Set([
                ...ops.map((op) => op.subject.userId),
                ...memberships.map((member) => member.userId),
              ]),
            ].toSorted();
            const users = z
              .array(bridgeUserSchema)
              .parse(await selectIds(db, tables.users, userColumns, userIds));
            const grantIds = ops.map((op) => op.after.id).toSorted();
            // Read/lock the roster's actual seats too, not merely the row this
            // batch proposes to extend. Shared reach depends on every peer.
            const entitlementRows =
              grantIds.length || orgs.length || userIds.length
                ? await bridgeRows(
                    db,
                    `SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ ${grantColumns} FROM egghead_Entitlement WHERE id IN (${grantIds.length ? grantIds.map(() => "?").join(",") : "NULL"}) OR organizationId IN (${orgs.length ? orgs.map(() => "?").join(",") : "NULL"}) OR userId IN (${userIds.length ? userIds.map(() => "?").join(",") : "NULL"}) ORDER BY id FOR UPDATE`,
                    [...grantIds, ...orgs, ...userIds],
                  )
                : [];
            const entitlements = z.array(dbGrant).parse(entitlementRows);
            const organizations = await selectIds(db, tables.organizations, "id", orgs);
            // Current locking reads. Empty/missing tables and every SQL error fail closed.
            // Deliberately all suppression rows, including lifted entries, plus map
            // range locks so a source cannot transfer to the Stripe writer mid-batch.
            const suppression = await bridgeRows(
              db,
              `SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ ${suppressionColumns} FROM egghead_ErasureSuppression ORDER BY hmac${options.lockSuppression === false ? "" : " FOR UPDATE"}`,
            );
            const mapping = await bridgeRows(
              db,
              "SELECT /*vt+ QUERY_TIMEOUT_MS=5000 */ sourceId FROM GrantSubscriptionMap ORDER BY sourceId FOR UPDATE",
            );
            return {
              users,
              entitlements,
              memberships,
              organizationIds: organizations.map((row) => z.string().parse(row["id"])),
              suppressionHmacs: suppression.map((row) => hmacSchema.parse(row["hmac"])),
              accountLifts: accountLifts(suppression),
              mappedSourceIds: mapping.map((row) => mappedSourceId.parse(row["sourceId"])),
              handedOver: await readHandedOver(db),
              writerEnabled,
            };
          },
          read: (id) => readGrant(db, id),
          async write(op) {
            const row = op.after;
            if (!row.userId || row.userId !== op.subject.userId || row.deletedAt !== null)
              throw new Error("bridge cannot write non-subject or deleted grant");
            if (op.kind === "add") {
              if (row.organizationId !== null)
                throw new Error("bridge cannot insert an organization-scoped grant");
              changed.parse(
                await db.execute(
                  "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                  [
                    row.id,
                    row.entitlementType,
                    row.userId,
                    row.organizationId,
                    row.organizationMembershipId,
                    row.sourceType,
                    row.sourceId,
                    JSON.stringify(row.metadata),
                    row.expiresAt === null ? null : sqlTime(row.expiresAt),
                  ],
                ),
              );
              return "written";
            }
            const before = op.before;
            if (!before) return "held";
            // Even an invalid direct caller reaches the independent SQL guard:
            // an earlier or NULL target compares false and affects zero rows.
            const expiry = row.expiresAt === null ? null : sqlTime(row.expiresAt);
            const mutation = z
              .tuple([
                z.object({ affectedRows: z.union([z.literal(0), z.literal(1)]) }),
                z.unknown(),
              ])
              .parse(
                await db.execute(
                  "UPDATE egghead_Entitlement SET expiresAt = ?, updatedAt = UTC_TIMESTAMP(3) WHERE id = ? AND expiresAt IS NOT NULL AND expiresAt < ? AND expiresAt <=> ? AND BINARY id = BINARY ? AND BINARY userId <=> BINARY ? AND BINARY organizationId <=> BINARY ? AND BINARY organizationMembershipId <=> BINARY ? AND BINARY sourceType = BINARY ? AND BINARY sourceId = BINARY ? AND BINARY entitlementType = BINARY ? AND metadata <=> CAST(? AS JSON) AND deletedAt IS NULL",
                  [
                    expiry,
                    row.id,
                    expiry,
                    before.expiresAt === null ? null : sqlTime(before.expiresAt),
                    before.id,
                    before.userId,
                    before.organizationId,
                    before.organizationMembershipId,
                    before.sourceType,
                    before.sourceId,
                    before.entitlementType,
                    JSON.stringify(before.metadata),
                  ],
                ),
              );
            return mutation[0].affectedRows === 1 ? "written" : "held";
          },
        });
        await db.commit();
        return result;
      } catch (error) {
        await db.rollback();
        throw error;
      }
    },
  };
}

/** Bind both custody-attested reader and writer usernames: host alone cannot identify a PS branch. */
export function bridgeTarget(raw: string, readerUsername: string, writerUsername: string) {
  const url = new URL(raw);
  if (url.protocol !== "mysql:" || !readerUsername || !writerUsername || !url.pathname.slice(1))
    throw new Error("bridge target configuration missing");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local && !url.hostname.endsWith(".connect.psdb.cloud"))
    throw new Error("bridge target host not approved");
  if (local && !/_(?:local|test)$/.test(url.pathname.slice(1)))
    throw new Error("bridge local target must be disposable");
  return {
    url,
    local,
    hash: bridgeHash(
      JSON.stringify([
        url.hostname,
        url.port || "3306",
        url.pathname,
        bridgeHash(readerUsername),
        bridgeHash(writerUsername),
      ]),
    ),
  };
}
// Keep native proofs on the same numeric wire contract as custody connections.
export const BRIDGE_MYSQL_INTEGER_OPTIONS = {
  supportBigNumbers: true,
  bigNumberStrings: true,
} as const;

export async function connectBridge(input: {
  raw: string;
  readerUsername: string;
  writerUsername: string;
  mode: "read" | "write";
}) {
  const target = bridgeTarget(input.raw, input.readerUsername, input.writerUsername);
  if (
    decodeURIComponent(target.url.username) !==
    (input.mode === "write" ? input.writerUsername : input.readerUsername)
  )
    throw new Error("bridge credential username does not match custody pin");
  const db = await mysql.createConnection({
    host: target.url.hostname,
    port: Number(target.url.port || 3306),
    user: decodeURIComponent(target.url.username),
    password: decodeURIComponent(target.url.password),
    database: target.url.pathname.slice(1),
    multipleStatements: false,
    timezone: "Z",
    dateStrings: true,
    ...BRIDGE_MYSQL_INTEGER_OPTIONS,
    connectTimeout: 10_000,
    ...(!target.local
      ? { ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" } }
      : {}),
  });
  try {
    await db.execute("SET time_zone = '+00:00'");
    // No row changes during planning/readback, even with an overprivileged lease.
    await db.execute(
      input.mode === "read"
        ? "SET SESSION TRANSACTION READ ONLY"
        : "SET SESSION TRANSACTION READ WRITE",
    );
    await db.execute("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    return { db, target: target.hash };
  } catch (error) {
    await db.end();
    throw error;
  }
}
