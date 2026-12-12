import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  buildExpectedProjection,
  newUserRow,
  projectionIds,
  subscriptionPaidThrough,
  type RailsAccessExport,
} from "./rails-access-delta";
import {
  assertBridgeFresh,
  bridgeGrantSchema,
  bridgeUserSchema,
  bridgeHash,
  canonicalBridge,
  hmacSchema,
  sequenceBridge,
  indexBridgeRows,
  type BridgeInputs,
  type BridgeSnapshot,
} from "./access-bridge-model";
import {
  bridgeExclusion,
  bridgeBinding,
  validateBridgeInputs,
  directGrant,
  exactMembership,
} from "./access-bridge-plan";

const iso = z.iso.datetime({ offset: true });
const id = z.string().min(1);
const railsId = z.string().regex(/^[1-9]\d*$/);
export const paidEvidenceSchema = z.strictObject({
  capturedAt: iso,
  coverage: z.tuple([
    z.literal("stripe-subscription"),
    z.literal("first-paid-invoice"),
    z.literal("latest-invoice"),
    z.literal("latest-charge"),
    z.literal("disputes"),
    z.literal("early-fraud-warnings"),
    z.literal("rails-user"),
    z.literal("rails-account"),
    z.literal("rails-membership"),
    z.literal("rails-email-changes"),
  ]),
  subjects: z.array(
    z.strictObject({
      railsUserId: railsId,
      railsAccountSubscriptionId: railsId,
      emailHmac: hmacSchema.nullable(),
      railsUserExists: z.boolean(),
      railsUserBanned: z.boolean(),
      railsEmailScrubbed: z.boolean(),
      railsConfirmedAt: iso.nullable(),
      railsAccountId: railsId.nullable(),
      railsAccountCreatedAt: iso.nullable(),
      railsAccountMemberCount: z.number().int().nonnegative(),
      railsAccountUserId: railsId.nullable(),
      stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
      stripeCustomerId: z.string().regex(/^cus_[A-Za-z0-9_]+$/),
      stripeStatus: id,
      railsStatus: id,
      railsHasMemberRole: z.boolean(),
      railsHasOwnerRole: z.boolean(),
      railsQuantity: z.number().int().positive(),
      railsPeriodEnd: iso.nullable(),
      stripeCreatedAt: iso,
      firstPaidInvoicePaidAt: iso,
      latestInvoiceStatus: id,
      stripePeriodEnd: iso.nullable(),
      disputed: z.boolean(),
      earlyFraudWarning: z.boolean(),
      riskLevel: z.enum(["normal", "not_assessed", "elevated", "highest"]),
      amountRefunded: z.number().int().nonnegative(),
      refunded: z.boolean(),
      emailChangedAt: iso.nullable(),
      emailHistoryAvailable: z.boolean(),
    }),
  ),
});
export type PaidEvidence = z.infer<typeof paidEvidenceSchema>;
export const cardTestingSchema = z.strictObject({
  capturedAt: iso,
  railsAccountIds: z.array(railsId),
  stripeCustomerIds: z.array(z.string().regex(/^cus_[A-Za-z0-9_]+$/)),
  emailHmacs: z.array(hmacSchema),
});
export type CardTesting = z.infer<typeof cardTestingSchema>;
export const paidUserSchema = z.strictObject({
  id,
  email: id,
  name: z.string(),
  role: z.literal("user"),
  fields: z.record(z.string(), z.unknown()),
  emailVerified: iso.nullable(),
  image: z.string().nullable(),
  createdAt: iso,
});
export const paidOrganizationSchema = z.strictObject({
  id,
  name: z.string().nullable(),
  personalOrganizationUserId: id.nullable(),
  fields: z.record(z.string(), z.unknown()),
  createdAt: iso.nullable(),
});
export const paidMembershipSchema = z.strictObject({
  id,
  organizationId: id,
  userId: id,
  invitedById: id,
  personalOrganizationUserId: id.nullable(),
  role: id,
  fields: z.record(z.string(), z.unknown()),
  createdAt: iso.nullable(),
});
const paidOpBase = z.strictObject({
  railsUserId: railsId,
  stripeSubscriptionId: id,
  grant: bridgeGrantSchema,
});
export const paidOpSchema = z
  .discriminatedUnion("kind", [
    paidOpBase.extend({ kind: z.literal("create_user"), user: paidUserSchema }),
    paidOpBase.extend({
      kind: z.literal("create_account_for_existing_user"),
      user: bridgeUserSchema,
      organization: paidOrganizationSchema,
      organizationBefore: paidOrganizationSchema.nullable(),
      membership: paidMembershipSchema,
    }),
  ])
  .refine(
    (op) =>
      op.grant.userId === op.user.id &&
      op.grant.organizationId === null &&
      op.grant.deletedAt === null &&
      op.grant.sourceType === "rails_account_subscription" &&
      op.grant.expiresAt !== null &&
      (op.kind === "create_user"
        ? op.user.id === projectionIds.user(op.railsUserId) &&
          op.user.fields["legacyRailsUserId"] === op.railsUserId
        : op.user.legacyRailsUserId === op.railsUserId &&
          op.membership.userId === op.user.id &&
          op.membership.organizationId === op.organization.id &&
          op.grant.organizationMembershipId === op.membership.id),
    "paid operations must preserve bound identity and direct scope",
  );
export type PaidOp = z.infer<typeof paidOpSchema>;
export const paidReasons = [
  "identity-collision",
  "source-ambiguous",
  "source-missing",
  "source-ineligible",
  "stripe-not-paid",
  "before-cutoff",
  "fraud-signal",
  "card-testing",
  "email-changed",
  "email-drift",
  "excluded-suppressed",
  "excluded-pending",
  "excluded-open",
  "excluded-exhausted",
  "writer-owned-skipped",
  "team-needs-existing-membership",
  "source-drift",
  "account-ambiguous",
  "concurrent-change",
] as const;
export type PaidReason = (typeof paidReasons)[number];
export const paidHeldSchema = z.strictObject({
  railsUserId: id,
  email: z.string().nullable(),
  reason: z.enum(paidReasons),
});
export type PaidHeld = z.infer<typeof paidHeldSchema>;
export const paidPlanSchema = z.strictObject({
  format: z.literal("egghead-new-paid-plan/v1"),
  target: hmacSchema,
  exportSha256: hmacSchema,
  exportedAt: iso,
  generatedAt: iso,
  maxAgeMs: z.number().int().positive(),
  cutoff: iso,
  evidenceSha256: hmacSchema,
  cardTestingSha256: hmacSchema,
  ops: z.array(paidOpSchema),
  emailHistoryGaps: z.number().int().nonnegative(),
});
export type PaidPlan = z.infer<typeof paidPlanSchema>;
export type PaidDraft = PaidPlan & { held: PaidHeld[] };
export function requireNewPaidApproval(flag: boolean, approval: string | undefined) {
  if (!flag || approval !== "1")
    throw new Error("new paid-user creation needs explicit mode and approval");
}
export function freezePaidPlan(draft: PaidDraft) {
  const { held: _held, ...data } = draft;
  const plan = paidPlanSchema.parse(data);
  const text = `${canonicalBridge(plan)}\n`;
  return { plan, text, hash: bridgeHash(text) };
}
export function parsePaidPlan(text: string, hash: string) {
  if (bridgeHash(text) !== hmacSchema.parse(hash)) throw new Error("new paid plan hash mismatch");
  const parsed = paidPlanSchema.parse(JSON.parse(text));
  if (new Set(parsed.ops.map((op) => op.user.id)).size !== parsed.ops.length)
    throw new Error("duplicate paid identity");
  return parsed;
}
export type PaidContext = {
  rails: RailsAccessExport;
  snapshot: BridgeSnapshot;
  inputs: BridgeInputs;
  evidence: PaidEvidence;
  cardTesting: CardTesting;
  cutoff: string;
  target: string;
  organizationRows?: z.infer<typeof paidOrganizationSchema>[];
};

export async function buildNewPaidPlan(context: PaidContext): Promise<PaidDraft> {
  const { rails, snapshot, inputs, target } = context;
  const cutoff = iso.parse(context.cutoff);
  assertBridgeFresh(rails.manifest.exportedAt, inputs.now, inputs.maxAgeMs);
  await validateBridgeInputs(snapshot, inputs, rails.manifest.exportedAt);
  const evidence = paidEvidenceSchema.parse(context.evidence);
  const cards = cardTestingSchema.parse(context.cardTesting);
  assertBridgeFresh(evidence.capturedAt, inputs.now, Math.min(inputs.maxAgeMs, 60_000));
  assertBridgeFresh(cards.capturedAt, inputs.now, inputs.maxAgeMs);
  if (Date.parse(cutoff) >= inputs.now) throw new Error("import cutoff must be in the past");
  const pairs = evidence.subjects.map(
    (row) => `${row.railsUserId}:${row.railsAccountSubscriptionId}`,
  );
  if (new Set(pairs).size !== pairs.length) throw new Error("duplicate paid evidence binding");
  const sourceBindings = new Map<string, string>();
  const stripeBindings = new Map<string, string>();
  evidence.subjects.forEach((row) => {
    const stripeSource = stripeBindings.get(row.stripeSubscriptionId);
    if (stripeSource && stripeSource !== row.railsAccountSubscriptionId)
      throw new Error("ambiguous Rails binding");
    stripeBindings.set(row.stripeSubscriptionId, row.railsAccountSubscriptionId);
    const old = sourceBindings.get(row.railsAccountSubscriptionId);
    if (old && old !== row.stripeSubscriptionId) throw new Error("ambiguous Stripe binding");
    sourceBindings.set(row.railsAccountSubscriptionId, row.stripeSubscriptionId);
  });
  const ops: PaidOp[] = [];
  const held: PaidHeld[] = [];
  let emailHistoryGaps = 0;
  evidence.subjects
    .filter((proof) => !rails.users.some((user) => user.railsUserId === proof.railsUserId))
    .forEach((proof) =>
      held.push({ railsUserId: proof.railsUserId, email: null, reason: "source-missing" }),
    );
  await sequenceBridge(rails.users, async (user) => {
    const candidateProofs = evidence.subjects.filter((row) => row.railsUserId === user.railsUserId);
    if (!candidateProofs.length) return;
    if (candidateProofs.length !== 1) {
      held.push({ railsUserId: user.railsUserId, email: user.email, reason: "source-ambiguous" });
      return;
    }
    const sourceSubs = rails.subscriptions.filter(
      (sub) =>
        candidateProofs.some(
          (proof) => proof.railsAccountSubscriptionId === sub.railsAccountSubscriptionId,
        ) && sub.members.some((m) => m.railsUserId === user.railsUserId && m.hasMemberRole),
    );
    // Bound subjects still use packet 1. An unbound paid collision is held, never merged.
    if (!sourceSubs.length) {
      held.push({ railsUserId: user.railsUserId, email: user.email, reason: "source-missing" });
      return;
    }
    const hold = (reason: PaidReason) => {
      held.push({ railsUserId: user.railsUserId, email: user.email, reason });
    };
    if (
      !user.email ||
      user.isBanned ||
      /^user_\d+_[0-9a-f]{8}@example\.com$/.test(normalizeSuppressionEmail(user.email))
    )
      return hold("source-ineligible");
    const normalized = normalizeSuppressionEmail(user.email);
    if (
      !normalized ||
      rails.users.filter((other) => normalizeSuppressionEmail(other.email ?? "") === normalized)
        .length !== 1
    )
      return hold("source-ambiguous");
    const exclusion = await bridgeExclusion(user.email, snapshot, inputs);
    if (
      exclusion === "excluded-suppressed" ||
      exclusion === "excluded-pending" ||
      exclusion === "excluded-open"
    )
      return hold(exclusion);
    const collisions = snapshot.users.filter(
      (existing) =>
        existing.id === projectionIds.user(user.railsUserId) ||
        existing.legacyRailsUserId === user.railsUserId ||
        normalizeSuppressionEmail(existing.email) === normalized,
    );
    const existing =
      collisions.length === 1 && collisions[0] && bridgeBinding(collisions[0], rails) === null
        ? collisions[0]
        : null;
    if (collisions.length && !existing) return hold("identity-collision");
    if (existing && z.object({ blocked: z.literal(1) }).safeParse(existing).success)
      return hold("source-ineligible");
    if (sourceSubs.length !== 1) return hold("source-ambiguous");
    const sub = sourceSubs[0];
    if (!sub) return hold("source-missing");
    if (snapshot.mappedSourceIds.includes(sub.railsAccountSubscriptionId))
      return hold("writer-owned-skipped");
    if (
      inputs.exhausted.pairs.some(
        (pair) => pair.railsAccountSubscriptionId === sub.railsAccountSubscriptionId,
      )
    )
      return hold("excluded-exhausted");
    const proof = evidence.subjects.find(
      (row) =>
        row.railsUserId === user.railsUserId &&
        row.railsAccountSubscriptionId === sub.railsAccountSubscriptionId,
    );
    if (!proof) return hold("source-missing");
    if (!proof.railsUserExists || proof.railsUserBanned || proof.railsEmailScrubbed)
      return hold("source-ineligible");
    if (
      proof.railsAccountId !== sub.railsAccountId ||
      proof.railsAccountMemberCount !== sub.members.length ||
      proof.railsAccountUserId !==
        sub.members.find((member) => member.railsUserId === user.railsUserId)?.railsAccountUserId ||
      proof.railsHasOwnerRole !==
        sub.members.find((member) => member.railsUserId === user.railsUserId)?.hasOwnerRole
    )
      return hold("source-drift");
    if (proof.emailHmac !== (await suppressionHmac(user.email, inputs.key)))
      return hold("email-drift");
    if (Date.parse(proof.firstPaidInvoicePaidAt) < Date.parse(proof.stripeCreatedAt))
      return hold("source-ambiguous");
    if (
      sub.status !== "active" ||
      proof.railsStatus !== "active" ||
      !proof.railsHasMemberRole ||
      !subscriptionPaidThrough(sub, inputs.now)
    )
      return hold("source-ineligible");
    if (
      proof.stripeStatus !== "active" ||
      proof.latestInvoiceStatus !== "paid" ||
      !proof.stripePeriodEnd ||
      Date.parse(proof.stripePeriodEnd) <= inputs.now ||
      !proof.railsPeriodEnd ||
      Date.parse(proof.railsPeriodEnd) <= inputs.now
    )
      return hold("stripe-not-paid");
    if (
      Date.parse(proof.stripeCreatedAt) <= Date.parse(cutoff) ||
      Date.parse(proof.firstPaidInvoicePaidAt) <= Date.parse(cutoff) ||
      Date.parse(proof.stripeCreatedAt) > inputs.now ||
      Date.parse(proof.firstPaidInvoicePaidAt) > inputs.now
    )
      return hold("before-cutoff");
    if (
      proof.disputed ||
      proof.earlyFraudWarning ||
      proof.refunded ||
      proof.amountRefunded > 0 ||
      proof.riskLevel === "elevated" ||
      proof.riskLevel === "highest"
    )
      return hold("fraud-signal");
    if (
      cards.emailHmacs.includes(proof.emailHmac) ||
      cards.stripeCustomerIds.includes(proof.stripeCustomerId) ||
      (sub.railsAccountId !== null && cards.railsAccountIds.includes(sub.railsAccountId))
    )
      return hold("card-testing");
    if (proof.emailChangedAt && Date.parse(proof.emailChangedAt) > Date.parse(cutoff))
      return hold("email-changed");
    if (!proof.emailHistoryAvailable) emailHistoryGaps++;
    if (sub.quantity !== proof.railsQuantity) return hold("source-drift");
    const team = sub.quantity !== 1 || sub.members.filter((m) => m.hasMemberRole).length !== 1;
    const imported = newUserRow(user);
    if (
      imported.emailVerified !==
      (proof.railsConfirmedAt === null ? null : new Date(proof.railsConfirmedAt).toISOString())
    )
      return hold("source-drift");
    if (normalizeSuppressionEmail(imported.email) !== normalized) return hold("email-drift");
    if (!z.email().safeParse(imported.email).success) return hold("source-ineligible");
    const newUser = paidUserSchema.parse(
      Object.assign({}, imported, {
        createdAt: imported.createdAt ?? new Date(inputs.now).toISOString(),
      }),
    );
    const identities = new Map([
      [
        user.railsUserId,
        existing
          ? { kind: "linked" as const, userId: existing.id }
          : { kind: "created" as const, userId: newUser.id, user: newUser },
      ],
    ]);
    const projection = buildExpectedProjection(rails, identities, [], new Map(), inputs.now);
    const expected = [...projection.entitlements.values()].find(
      (grant) =>
        grant.userId === (existing?.id ?? newUser.id) &&
        grant.sourceType === "rails_account_subscription" &&
        grant.sourceId === sub.railsAccountSubscriptionId,
    );
    if (!expected) return hold("source-ineligible");
    const boundary = Math.min(
      Date.parse(expected.expiresAt ?? ""),
      Date.parse(proof.stripePeriodEnd),
      Date.parse(proof.railsPeriodEnd),
    );
    if (!Number.isFinite(boundary) || boundary <= inputs.now) return hold("source-ineligible");
    const direct = directGrant(expected, new Map());
    if (snapshot.entitlements.some((row) => row.id === direct.id)) return hold("account-ambiguous");
    if (existing) {
      if (
        team ||
        sub.members.length !== 1 ||
        !proof.railsAccountCreatedAt ||
        Date.parse(proof.railsAccountCreatedAt) <= Date.parse(cutoff) ||
        Date.parse(proof.railsAccountCreatedAt) > inputs.now
      )
        return hold("account-ambiguous");
      const orgId = projectionIds.organization(sub.railsAccountId ?? "");
      const proposedOrganization = projection.organizations.get(orgId);
      const membership = direct.organizationMembershipId
        ? projection.memberships.get(direct.organizationMembershipId)
        : undefined;
      if (
        !proposedOrganization ||
        !membership ||
        snapshot.memberships.some((row) => row.organizationId === orgId || row.id === membership.id)
      )
        return hold("account-ambiguous");
      const present = snapshot.organizationIds.includes(orgId);
      const before = present ? context.organizationRows?.find((row) => row.id === orgId) : null;
      if (
        present &&
        (!before ||
          before.fields["legacyRailsAccountId"] !== sub.railsAccountId ||
          before.fields["source"] !== "rails_account_subscription" ||
          before.personalOrganizationUserId !== null)
      )
        return hold("account-ambiguous");
      const organization =
        before ??
        paidOrganizationSchema.parse(
          Object.assign({}, proposedOrganization, {
            personalOrganizationUserId: null,
            createdAt: new Date(proof.railsAccountCreatedAt).toISOString(),
          }),
        );
      ops.push(
        paidOpSchema.parse({
          kind: "create_account_for_existing_user",
          railsUserId: user.railsUserId,
          stripeSubscriptionId: proof.stripeSubscriptionId,
          user: {
            id: existing.id,
            email: existing.email,
            legacyRailsUserId: existing.legacyRailsUserId,
          },
          organization,
          organizationBefore: before ?? null,
          membership: Object.assign({}, membership, { personalOrganizationUserId: null }),
          grant: Object.assign({}, direct, { expiresAt: new Date(boundary).toISOString() }),
        }),
      );
      return;
    }
    if (
      team &&
      !exactMembership(direct, {
        memberships: indexBridgeRows(snapshot.memberships, (row) => row.id),
        subscriptions: indexBridgeRows(
          rails.subscriptions,
          (row) => row.railsAccountSubscriptionId,
        ),
        organizationIds: new Set(snapshot.organizationIds),
      })
    )
      return hold("team-needs-existing-membership");
    const grant = bridgeGrantSchema.parse(
      Object.assign({}, direct, {
        organizationId: null,
        organizationMembershipId: team ? direct.organizationMembershipId : null,
        expiresAt: new Date(boundary).toISOString(),
        deletedAt: null,
        metadata: Object.assign({}, direct.metadata, {
          bridgeOrganizationId: expected.organizationId,
          bridgeMembershipId: expected.organizationMembershipId,
          bridgeNewPaidIndividual: !team,
        }),
      }),
    );
    ops.push({
      kind: "create_user",
      railsUserId: user.railsUserId,
      stripeSubscriptionId: proof.stripeSubscriptionId,
      user: newUser,
      grant,
    });
  });
  return {
    format: "egghead-new-paid-plan/v1",
    target,
    exportSha256: rails.sha256,
    exportedAt: rails.manifest.exportedAt,
    generatedAt: new Date(inputs.now).toISOString(),
    maxAgeMs: inputs.maxAgeMs,
    cutoff,
    evidenceSha256: bridgeHash(canonicalBridge(evidence)),
    cardTestingSha256: bridgeHash(canonicalBridge(cards)),
    ops,
    emailHistoryGaps,
    held,
  };
}
