import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { validateBridgeCustody } from "./access-bridge-plan";
import { railsTimestampToIso } from "./rails-access-delta";
import { bridgeMysqlStore, bridgeRows, type BridgeDb } from "./access-bridge-mysql";
import {
  bridgeUserSchema,
  canonicalBridge,
  sequenceBridge,
  sameGrant,
  assertBridgeFresh,
  bridgeHash,
  hmacSchema,
  type BridgeInputs,
  type BridgeSnapshot,
} from "./access-bridge-model";
import {
  buildNewPaidPlan,
  paidOpSchema,
  paidPlanSchema,
  paidOrganizationSchema,
  paidMembershipSchema,
  type PaidOp,
  paidUserSchema,
  requireNewPaidApproval,
  type PaidPlan,
  type PaidHeld,
  type PaidContext,
  type PaidEvidence,
  type CardTesting,
} from "./access-bridge-new-paid";

const iso = z.iso.datetime({ offset: true });
const dbDate = z.preprocess(
  (value) =>
    typeof value === "string"
      ? new Date(`${value.replace(" ", "T")}Z`.replace(/ZZ$/, "Z")).toISOString()
      : value,
  iso.nullable(),
);
const dbUser = paidUserSchema.extend({
  role: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  createdAt: dbDate,
  emailVerified: dbDate,
  fields: z.preprocess(
    (value) => (typeof value === "string" ? JSON.parse(value) : value),
    z.record(z.string(), z.unknown()).nullable(),
  ),
});
const affectedOne = z.tuple([z.object({ affectedRows: z.literal(1) }), z.unknown()]);
const sqlTime = (value: string | null) =>
  value === null ? null : new Date(value).toISOString().slice(0, 23).replace("T", " ");
export async function readPaidUser(db: BridgeDb, id: string, lock: boolean) {
  const rows = await bridgeRows(
    db,
    `SELECT id, email, name, role, fields, emailVerified, image, createdAt FROM egghead_User WHERE id = ?${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  if (rows.length > 1) throw new Error("duplicate paid user row");
  return rows[0] ? dbUser.parse(rows[0]) : null;
}
export async function readPaidBindings(db: BridgeDb, lock: boolean) {
  return z
    .array(bridgeUserSchema.extend({ blocked: z.union([z.literal(0), z.literal(1)]) }))
    .parse(
      await bridgeRows(
        db,
        `SELECT id, email, legacyRailsUserId, CASE WHEN role = 'banned' OR JSON_UNQUOTE(JSON_EXTRACT(fields, '$.isBanned')) IN ('true', '1') THEN 1 ELSE 0 END AS blocked FROM egghead_User ORDER BY id${lock ? " FOR UPDATE" : ""}`,
      ),
    );
}
export async function readPaidOrganization(db: BridgeDb, id: string, lock: boolean) {
  const rows = await bridgeRows(
    db,
    `SELECT id, name, personalOrganizationUserId, fields, createdAt FROM egghead_Organization WHERE id = ?${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  if (!rows[0]) return null;
  const parsed = paidOrganizationSchema
    .extend({ createdAt: dbDate, fields: dbUser.shape.fields })
    .parse(rows[0]);
  return Object.assign({}, parsed, { fields: parsed.fields ?? {} });
}
export async function readPaidMembership(db: BridgeDb, id: string, lock: boolean) {
  const rows = await bridgeRows(
    db,
    `SELECT id, organizationId, userId, invitedById, personalOrganizationUserId, role, fields, createdAt FROM egghead_OrganizationMembership WHERE id = ?${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  return rows[0] ? paidMembershipSchema.extend({ createdAt: dbDate }).parse(rows[0]) : null;
}
export async function paidUserMatches(db: BridgeDb, op: PaidOp, lock: boolean) {
  const row = await readPaidUser(db, op.user.id, lock);
  if (
    !row ||
    row.role === "banned" ||
    row.fields?.["isBanned"] === true ||
    row.fields?.["isBanned"] === "true"
  )
    return false;
  return op.kind === "create_user"
    ? canonicalBridge(row) === canonicalBridge(op.user)
    : row.fields?.["legacyRailsUserId"] === op.railsUserId &&
        normalizeSuppressionEmail(row.email ?? "") === normalizeSuppressionEmail(op.user.email);
}
export function requirePaidRollbackApproval(flag: boolean, approval: string | undefined) {
  if (!flag || approval !== "1")
    throw new Error("receipt rollback requires its own explicit approval");
}
class PaidCollision extends Error {}
export const paidEntrySchema = z.strictObject({ op: paidOpSchema, insertedAt: iso });
export type PaidEntry = z.infer<typeof paidEntrySchema>;
export const paidJournalEvent = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("header"),
    format: z.literal("egghead-new-paid-receipt/v1"),
    receiptId: z.uuid(),
    target: z.string(),
    planHash: z.string(),
    startedAt: iso,
  }),
  z.strictObject({ type: z.literal("prepared"), entry: paidEntrySchema }),
  z.strictObject({ type: z.literal("committed"), userId: z.string(), at: iso }),
]);
export type PaidJournalEvent = z.infer<typeof paidJournalEvent>;

/** Lifecycle: Planned -> Revalidated -> Prepared -> Committed. Any precommit
 * fault -> RolledBack. Missing commit acknowledgement -> Uncertain (manual).
 * Rollback -> GrantsEnded -> UserKept | UserDeleted, never an implicit resume. */
export async function applyNewPaidPlan(input: {
  flag: boolean;
  approval: string | undefined;
  plan: PaidPlan;
  context: Pick<PaidContext, "rails" | "target">;
  db: BridgeDb;
  writerEnabled: boolean;
  loadInputs(): Promise<BridgeInputs>;
  readPaid(): Promise<{ evidence: PaidEvidence; cardTesting: CardTesting }>;
  journal(event: PaidJournalEvent): Promise<void>;
}) {
  requireNewPaidApproval(input.flag, input.approval);
  const { context, db } = input;
  const plan = paidPlanSchema.parse(input.plan);
  if (
    plan.target !== context.target ||
    plan.exportSha256 !== context.rails.sha256 ||
    plan.exportedAt !== context.rails.manifest.exportedAt
  )
    throw new Error("new paid plan target/source mismatch");
  const held: PaidHeld[] = [];
  let created = 0;
  let createAccountForExistingUser = 0;
  const store = bridgeMysqlStore(db, input.writerEnabled);
  // Empty plans still require fresh source and all custody preflights.
  const initial = structuredClone(await input.loadInputs());
  assertBridgeFresh(plan.exportedAt, initial.now, plan.maxAgeMs);
  if (!plan.ops.length) {
    await store.transaction(async (tx) => {
      const snapshot = await tx.snapshot([]);
      await buildNewPaidPlan(
        Object.assign({}, context, await input.readPaid(), {
          snapshot,
          inputs: initial,
          cutoff: plan.cutoff,
        }),
      );
    });
  }
  await sequenceBridge(plan.ops, async (op) => {
    const inputs = structuredClone(await input.loadInputs());
    inputs.maxAgeMs = plan.maxAgeMs;
    if (Date.parse(inputs.pending.generatedAt) <= Date.parse(plan.generatedAt))
      throw new Error("new paid apply needs new pending capture");
    assertBridgeFresh(plan.exportedAt, inputs.now, plan.maxAgeMs);
    try {
      const outcome = await store.transaction(
        async (
          tx,
        ): Promise<{ kind: "held"; held: PaidHeld } | { kind: "created"; entry: PaidEntry }> => {
          // Reuse packet 1's locking suppression/map/membership and grant reads.
          const scope = {
            kind: "add" as const,
            subject: { railsUserId: op.railsUserId, userId: op.user.id, email: op.user.email },
            before: null,
            after: op.grant,
          };
          const locked = await tx.snapshot([scope]);
          // Indexed equality is broader than canonical email equality under CB's
          // collation. The unique email and Rails-id keys arbitrate concurrent signup.
          const collision = await bridgeRows(
            db,
            "SELECT id FROM egghead_User WHERE id = ? OR email = ? OR legacyRailsUserId = ? FOR UPDATE",
            [op.user.id, op.user.email, op.railsUserId],
          );
          if (op.kind === "create_user" && collision.length)
            return {
              kind: "held",
              held: {
                railsUserId: op.railsUserId,
                email: op.user.email,
                reason: "identity-collision",
              },
            };
          // Canonical normalization also catches unusual stored whitespace; do not
          // treat SQL collation as the suppression identity contract.
          const allUsers = await readPaidBindings(db, true);
          const snapshot: BridgeSnapshot = Object.assign({}, locked, { users: allUsers });
          // The read-only Rails/Stripe producer runs INSIDE this transaction and
          // must provide a new capture, not replay the approved plan's proof.
          const organizationRows =
            op.kind === "create_account_for_existing_user"
              ? [await readPaidOrganization(db, op.organization.id, true)].filter(
                  (row) => row !== null,
                )
              : [];
          if (
            op.kind === "create_account_for_existing_user" &&
            !(await paidUserMatches(db, op, true))
          )
            return {
              kind: "held",
              held: {
                railsUserId: op.railsUserId,
                email: op.user.email,
                reason: "identity-collision",
              },
            };
          const fresh = await input.readPaid();
          if (Date.parse(fresh.evidence.capturedAt) <= Date.parse(plan.generatedAt))
            throw new Error("new paid apply needs new live paid evidence");
          inputs.now = Date.now();
          const current = await buildNewPaidPlan(
            Object.assign({}, context, fresh, {
              snapshot,
              inputs,
              cutoff: plan.cutoff,
              organizationRows,
            }),
          );
          const candidate = current.ops.find((row) => row.user.id === op.user.id);
          // The importer's fallback creation clock is frozen with the approved
          // proposal when Rails has no timestamp. Never invent a new identity.
          const sourceUser = context.rails.users.find((row) => row.railsUserId === op.railsUserId);
          const allowed =
            candidate?.kind === "create_user" &&
            op.kind === "create_user" &&
            sourceUser &&
            railsTimestampToIso(sourceUser.createdAt) === null
              ? Object.assign({}, candidate, {
                  user: Object.assign({}, candidate.user, { createdAt: op.user.createdAt }),
                })
              : candidate;
          if (!allowed || canonicalBridge(allowed) !== canonicalBridge(op)) {
            const reason =
              current.held.find((row) => row.railsUserId === op.railsUserId)?.reason ??
              "source-drift";
            return {
              kind: "held",
              held: { railsUserId: op.railsUserId, email: op.user.email, reason },
            };
          }
          try {
            if (op.kind === "create_user") {
              // Exactly the importer's eight fields from newUserRow; generated
              // legacyRailsUserId is never assigned independently. No upsert/merge.
              affectedOne.parse(
                await db.execute(
                  "INSERT INTO egghead_User (id, email, name, role, fields, emailVerified, image, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                  [
                    op.user.id,
                    op.user.email,
                    op.user.name,
                    op.user.role,
                    JSON.stringify(op.user.fields),
                    sqlTime(op.user.emailVerified),
                    op.user.image,
                    sqlTime(op.user.createdAt),
                  ],
                ),
              );
            } else {
              if (
                canonicalBridge(await readPaidOrganization(db, op.organization.id, true)) !==
                canonicalBridge(op.organizationBefore)
              )
                throw new Error("account before-image changed");
              const peers = await bridgeRows(
                db,
                "SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ? OR id = ? FOR UPDATE",
                [op.organization.id, op.membership.id],
              );
              if (peers.length) throw new PaidCollision();
              if (op.organizationBefore === null)
                affectedOne.parse(
                  await db.execute(
                    "INSERT INTO egghead_Organization (id, name, fields, createdAt) VALUES (?, ?, ?, ?)",
                    [
                      op.organization.id,
                      op.organization.name,
                      JSON.stringify(op.organization.fields),
                      sqlTime(op.organization.createdAt),
                    ],
                  ),
                );
              const member = op.membership;
              affectedOne.parse(
                await db.execute(
                  "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, role, fields, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
                  [
                    member.id,
                    member.organizationId,
                    member.userId,
                    member.invitedById,
                    member.role,
                    JSON.stringify(member.fields),
                    sqlTime(member.createdAt),
                  ],
                ),
              );
            }
          } catch (error) {
            if (
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "ER_DUP_ENTRY"
            )
              throw new PaidCollision();
            throw error;
          }
          if ((await tx.write(scope)) !== "written")
            throw new Error("new paid grant insertion held");
          if (
            op.kind === "create_account_for_existing_user" &&
            (canonicalBridge(await readPaidOrganization(db, op.organization.id, true)) !==
              canonicalBridge(op.organization) ||
              canonicalBridge(await readPaidMembership(db, op.membership.id, true)) !==
                canonicalBridge(op.membership))
          )
            throw new Error("new account write readback mismatch");
          if (
            !(await paidUserMatches(db, op, true)) ||
            !sameGrant(await tx.read(op.grant.id), op.grant)
          )
            throw new Error("new paid write readback mismatch");
          const entry: PaidEntry = { op, insertedAt: new Date().toISOString() };
          await input.journal({ type: "prepared", entry });
          // Recheck paid/fraud/account/card facts while SQL scope remains locked.
          // Use the locked BEFORE snapshot: our own inserts are already verified.
          const finalPaid = await input.readPaid();
          inputs.now = Date.now();
          const finalDraft = await buildNewPaidPlan(
            Object.assign({}, context, finalPaid, {
              snapshot,
              inputs,
              cutoff: plan.cutoff,
              organizationRows,
            }),
          );
          const finalCandidate = finalDraft.ops.find((row) => row.user.id === op.user.id);
          const finalAllowed =
            finalCandidate?.kind === "create_user" &&
            op.kind === "create_user" &&
            sourceUser &&
            railsTimestampToIso(sourceUser.createdAt) === null
              ? Object.assign({}, finalCandidate, {
                  user: Object.assign({}, finalCandidate.user, { createdAt: op.user.createdAt }),
                })
              : finalCandidate;
          if (!finalAllowed || canonicalBridge(finalAllowed) !== canonicalBridge(op))
            throw new Error("paid source or card-testing evidence changed before commit");
          const hmac = await suppressionHmac(op.user.email, inputs.key);
          const canaryProof = canonicalBridge(inputs.canaries);
          // Final pending/open capture comes AFTER every crypto, external paid
          // read and journal fsync. Only synchronous comparison precedes COMMIT.
          // A deletion arriving in the remaining cross-system gap is detected
          // next run; the separate erasure path owns revocation.
          const beforeCommit = await input.loadInputs();
          beforeCommit.maxAgeMs = plan.maxAgeMs;
          validateBridgeCustody(beforeCommit, context.rails.manifest.exportedAt);
          if (
            beforeCommit.key !== inputs.key ||
            canonicalBridge(beforeCommit.canaries) !== canaryProof ||
            inputs.pending.hmacs.includes(hmac) !== beforeCommit.pending.hmacs.includes(hmac) ||
            inputs.open.hmacs.includes(hmac) !== beforeCommit.open.hmacs.includes(hmac) ||
            beforeCommit.exhausted.pairs.some(
              (pair) => pair.railsAccountSubscriptionId === op.grant.sourceId,
            )
          )
            throw new Error("deletion custody changed before paid commit");
          return { kind: "created", entry };
        },
      );
      if (outcome.kind === "held") held.push(outcome.held);
      else {
        await input.journal({
          type: "committed",
          userId: outcome.entry.op.user.id,
          at: new Date().toISOString(),
        });
        if (outcome.entry.op.kind === "create_user") created++;
        else createAccountForExistingUser++;
      }
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : null;
      if (
        !(error instanceof PaidCollision) &&
        code !== "ER_DUP_ENTRY" &&
        code !== "ER_LOCK_DEADLOCK" &&
        code !== "ER_LOCK_WAIT_TIMEOUT"
      )
        throw error;
      held.push({
        railsUserId: op.railsUserId,
        email: op.user.email,
        reason: error instanceof PaidCollision ? "identity-collision" : "concurrent-change",
      });
    }
  });
  return { created, createAccountForExistingUser, held };
}

export function parsePaidReceipt(text: string, receiptId: string, hash: string, target: string) {
  const events = text
    .trimEnd()
    .split("\n")
    .map((line) => paidJournalEvent.parse(JSON.parse(line)));
  const header = events[0];
  if (header?.type !== "header" || header.receiptId !== receiptId || header.target !== target)
    throw new Error("paid receipt identity mismatch");
  // Frozen whole-file approval, not a checksum inferred from the mutable input.
  if (bridgeHash(text) !== hmacSchema.parse(hash)) throw new Error("paid receipt hash mismatch");
  const prepared = new Map<string, PaidEntry>();
  const committed = new Map<string, PaidEntry>();
  events.slice(1).forEach((event) => {
    if (event.type === "header") throw new Error("repeated paid receipt header");
    if (event.type === "prepared") {
      if (prepared.has(event.entry.op.user.id)) throw new Error("duplicate prepared paid user");
      prepared.set(event.entry.op.user.id, event.entry);
    } else {
      const entry = prepared.get(event.userId);
      if (!entry || committed.has(event.userId))
        throw new Error("invalid paid commit acknowledgement");
      committed.set(event.userId, entry);
    }
  });
  return {
    header,
    entries: [...committed.values()],
    uncertain: [...prepared.keys()].filter((key) => !committed.has(key)).length,
  };
}

export const paidAuthAuditSchema = z.strictObject({
  receiptId: z.uuid(),
  capturedAt: iso,
  complete: z.literal(true),
  authQuiesced: z.literal(true),
  quiescenceReference: z.string().min(1),
  users: z.array(
    z.strictObject({
      userId: z.string(),
      from: iso,
      through: iso,
      signIns: z.number().int().nonnegative(),
    }),
  ),
});
export type PaidAuthAudit = z.infer<typeof paidAuthAuditSchema>;
export type RollbackKept = { userId: string; railsUserId: string; email: string; reason: string };
const keep = (reason: string) => ({ reason, deleted: false });
export async function rollbackNewPaid(input: {
  flag: boolean;
  approval: string | undefined;
  db: BridgeDb;
  writerEnabled: boolean;
  receipt: ReturnType<typeof parsePaidReceipt>;
  audit: PaidAuthAudit | null;
  journal(event: {
    userId: string;
    state: "grants-ended" | "user-deleted" | "user-kept";
    at: string;
  }): Promise<void>;
}) {
  requirePaidRollbackApproval(input.flag, input.approval);
  const kept: RollbackKept[] = [];
  let grantsEnded = 0;
  let grantsAlreadyExpired = 0;
  let usersDeleted = 0;
  const store = bridgeMysqlStore(input.db, input.writerEnabled);
  await sequenceBridge(input.receipt.entries, async ({ op, insertedAt }) => {
    const rollbackScope = {
      kind: "add" as const,
      subject: { railsUserId: op.railsUserId, userId: op.user.id, email: op.user.email },
      before: null,
      after: op.grant,
    };
    // Commit access removal FIRST. A later auth/schema/user-delete failure
    // must never roll back the already-verified grant expiry.
    const endedGrant = await store.transaction(async (tx) => {
      const locked = await tx.snapshot([rollbackScope]);
      if (
        locked.mappedSourceIds.includes(op.grant.sourceId) ||
        !sameGrant(await tx.read(op.grant.id), op.grant)
      )
        return null;
      const after = Object.assign({}, op.grant, { expiresAt: new Date().toISOString() });
      // Explicit receipt-hash-approved revocation seam. NEVER call the
      // monotonic bridge writer here. The locked receipt after-image must match.
      if (op.grant.expiresAt !== null && Date.parse(op.grant.expiresAt) <= Date.now())
        return op.grant;
      const mutation = z
        .tuple([z.object({ affectedRows: z.union([z.literal(0), z.literal(1)]) }), z.unknown()])
        .parse(
          await input.db.execute(
            "UPDATE egghead_Entitlement SET expiresAt = ?, updatedAt = UTC_TIMESTAMP(3) WHERE BINARY id = BINARY ? AND BINARY userId <=> BINARY ? AND BINARY organizationId <=> BINARY ? AND BINARY organizationMembershipId <=> BINARY ? AND BINARY sourceType = BINARY ? AND BINARY sourceId = BINARY ? AND BINARY entitlementType = BINARY ? AND metadata <=> CAST(? AS JSON) AND expiresAt <=> ? AND deletedAt IS NULL",
            [
              sqlTime(after.expiresAt),
              op.grant.id,
              op.grant.userId,
              op.grant.organizationId,
              op.grant.organizationMembershipId,
              op.grant.sourceType,
              op.grant.sourceId,
              op.grant.entitlementType,
              JSON.stringify(op.grant.metadata),
              sqlTime(op.grant.expiresAt),
            ],
          ),
        );
      if (mutation[0].affectedRows !== 1) return null;
      if (!sameGrant(await tx.read(op.grant.id), after))
        throw new Error("rollback grant end readback failed");
      return after;
    });
    if (!endedGrant) {
      kept.push({
        userId: op.user.id,
        railsUserId: op.railsUserId,
        email: op.user.email,
        reason: "grant-drift-mapped-or-missing",
      });
      await input.journal({ userId: op.user.id, state: "user-kept", at: new Date().toISOString() });
      return;
    }
    if (sameGrant(endedGrant, op.grant)) grantsAlreadyExpired++;
    else grantsEnded++;
    await input.journal({
      userId: op.user.id,
      state: "grants-ended",
      at: new Date().toISOString(),
    });
    const result = await store.transaction(async (tx) => {
      const scope = {
        kind: "add" as const,
        subject: { railsUserId: op.railsUserId, userId: op.user.id, email: op.user.email },
        before: null,
        after: op.grant,
      };
      const currentScope = await tx.snapshot([scope]);
      if (currentScope.mappedSourceIds.includes(op.grant.sourceId))
        return keep("writer-owned-after-expiry");
      if (op.kind === "create_account_for_existing_user")
        return keep("existing_user_and_account_kept");
      if (!sameGrant(await tx.read(op.grant.id), endedGrant))
        return keep("grant-drift-after-expiry");
      const user = await readPaidUser(input.db, op.user.id, true);
      if (canonicalBridge(user) !== canonicalBridge(op.user)) return keep("user-drift-or-missing");
      const parsedAudit = paidAuthAuditSchema.safeParse(input.audit);
      const audit = parsedAudit.success ? parsedAudit.data : null;
      if (!audit || audit.receiptId !== input.receipt.header.receiptId)
        return keep("user_kept_no_signin_audit");
      try {
        assertBridgeFresh(audit.capturedAt, Date.now(), 60_000);
      } catch {
        return keep("auth-audit-stale");
      }
      const matches = audit.users.filter((candidate) => candidate.userId === op.user.id);
      const proof = matches[0];
      if (
        matches.length !== 1 ||
        !proof ||
        Date.parse(proof.from) > Date.parse(insertedAt) ||
        Date.parse(proof.through) < Date.parse(audit.capturedAt) ||
        proof.signIns !== 0
      )
        return keep("sign-in-or-audit-coverage");
      const related = await sequenceBridge(
        [
          "egghead_Session",
          "egghead_Account",
          "egghead_ResourceProgress",
          "egghead_OrganizationMembership",
          "egghead_Purchase",
          "egghead_MerchantCustomer",
        ],
        (table) =>
          bridgeRows(input.db, `SELECT userId FROM ${table} WHERE userId = ? LIMIT 1 FOR UPDATE`, [
            op.user.id,
          ]),
      );
      if (related.some((rows) => rows.length)) return keep("related-activity-or-ownership");
      const otherGrants = await bridgeRows(
        input.db,
        "SELECT id FROM egghead_Entitlement WHERE userId = ? AND id <> ? LIMIT 1 FOR UPDATE",
        [op.user.id, op.grant.id],
      );
      if (otherGrants.length) return keep("other-grants");
      const actions = await bridgeRows(
        input.db,
        "SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND (TABLE_NAME IN ('egghead_User', 'egghead_Entitlement') OR REFERENCED_TABLE_NAME IN ('egghead_User', 'egghead_Entitlement')) AND DELETE_RULE IN ('CASCADE', 'SET NULL')",
      );
      if (actions.length) return keep("unreviewed-referential-action");
      const ownership = await bridgeRows(
        input.db,
        "SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LEFT(TABLE_NAME, 8) = 'egghead_' AND TABLE_NAME NOT IN ('egghead_User', 'egghead_Entitlement') AND COLUMN_NAME IN ('userId', 'invitedById', 'createdById', 'authorId', 'sourceUserId', 'targetUserId', 'verifiedByUserId', 'personalOrganizationUserId') ORDER BY TABLE_NAME, COLUMN_NAME",
      );
      const extra = await sequenceBridge(ownership, (row) => {
        const table = z
          .string()
          .regex(/^egghead_[A-Za-z0-9_]+$/)
          .parse(row["tableName"]);
        const column = z
          .enum([
            "userId",
            "invitedById",
            "createdById",
            "authorId",
            "sourceUserId",
            "targetUserId",
            "verifiedByUserId",
            "personalOrganizationUserId",
          ])
          .parse(row["columnName"]);
        return bridgeRows(
          input.db,
          `SELECT \`${column}\` FROM \`${table}\` WHERE \`${column}\` = ? LIMIT 1 FOR UPDATE`,
          [op.user.id],
        );
      });
      if (extra.some((rows) => rows.length)) return keep("other-owned-rows");
      // Delete only the receipt's now-ended grant before its untouched parent.
      affectedOne.parse(
        await input.db.execute("DELETE FROM egghead_Entitlement WHERE id = ? AND userId = ?", [
          op.grant.id,
          op.user.id,
        ]),
      );
      affectedOne.parse(
        await input.db.execute("DELETE FROM egghead_User WHERE id = ?", [op.user.id]),
      );
      if ((await readPaidUser(input.db, op.user.id, true)) || (await tx.read(op.grant.id)))
        throw new Error("rollback delete readback failed");
      return { reason: "", deleted: true };
    });
    if (result.deleted) {
      usersDeleted++;
      await input.journal({
        userId: op.user.id,
        state: "user-deleted",
        at: new Date().toISOString(),
      });
    } else {
      kept.push({
        userId: op.user.id,
        railsUserId: op.railsUserId,
        email: op.user.email,
        reason: result.reason,
      });
      await input.journal({ userId: op.user.id, state: "user-kept", at: new Date().toISOString() });
    }
  });
  return {
    grantsEnded,
    grantsAlreadyExpired,
    usersDeleted,
    kept,
    uncertain: input.receipt.uncertain,
  };
}
