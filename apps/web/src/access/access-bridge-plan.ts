import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import {
  buildExpectedProjection,
  DELTA_OWNED_SOURCE_TYPES,
  partitionBackingGrants,
  railsProEligible,
  splitLegacyByAccountGrant,
  subscriptionPaidThrough,
  membershipGrants,
  type IdentityOutcome,
  type RailsAccessExport,
  type RailsUser,
  type ExpectedEntitlement,
} from "./rails-access-delta";
import {
  assertBridgeFresh,
  bridgeHash,
  canonicalBridge,
  emptyBridgeCounts,
  pendingSchema,
  openSchema,
  canariesSchema,
  exhaustedSchema,
  sequenceBridge,
  sameBridgeExpiry,
  indexBridgeRows,
  type BridgeBucket,
  type BridgeDraft,
  type BridgeWould,
  type BridgeGrant,
  type BridgeHeld,
  type BridgeInputs,
  type BridgeSnapshot,
  type BridgeUser,
} from "./access-bridge-model";

const sourceOwned = (row: BridgeGrant) =>
  DELTA_OWNED_SOURCE_TYPES.has(row.sourceType) && row.sourceType !== "rails_bare_pro_active";
export const bridgeLive = (row: BridgeGrant, now: number) =>
  row.deletedAt === null && (row.expiresAt === null || Date.parse(row.expiresAt) > now);
const sameAccessScope = (a: BridgeGrant, b: BridgeGrant) =>
  ["sellableId", "sellableType", "restrictedToCountry"].every(
    (key) => (a.metadata[key] ?? null) === (b.metadata[key] ?? null),
  );
const sameIdentity = (a: BridgeGrant, b: BridgeGrant) =>
  a.id === b.id &&
  a.userId === b.userId &&
  a.organizationId === b.organizationId &&
  a.organizationMembershipId === b.organizationMembershipId &&
  a.sourceId === b.sourceId &&
  a.sourceType === b.sourceType &&
  a.entitlementType === b.entitlementType;
/** Packet 2's rule for an individual seat: one seat with one member. Anything
 * else is a team, whose grant keeps its membership. */
export const bridgeIndividualSubscription = (
  sub: Pick<RailsAccessExport["subscriptions"][number], "quantity" | "members">,
) => sub.quantity === 1 && sub.members.filter((member) => member.hasMemberRole).length === 1;
/**
 * Packet 2 (access-bridge-new-paid) writes a new individual buyer's grant with
 * no membership, naming the expected one in metadata instead. Only that exact
 * shape stands in for the membership: an individual Rails subscription by
 * packet 2's own rule, the individual flag set to true and the named
 * membership the expected one. Every other identity field must still match.
 * A team grant keeps its membership, so a forged flag on one is still a gap.
 * Used only to count coverage; packet 1 keeps the strict check, so it holds
 * such a row as ambiguous and never repairs it.
 */
const sameGrantedIdentity = (
  current: BridgeGrant,
  expected: BridgeGrant,
  individualSources: ReadonlySet<string>,
) =>
  sameIdentity(current, expected) ||
  (expected.sourceType === "rails_account_subscription" &&
    individualSources.has(expected.sourceId) &&
    current.organizationMembershipId === null &&
    current.metadata["bridgeNewPaidIndividual"] === true &&
    current.metadata["bridgeMembershipId"] === expected.organizationMembershipId &&
    sameIdentity(
      Object.assign({}, current, { organizationMembershipId: expected.organizationMembershipId }),
      expected,
    ));
export function bridgeWriterOwned(
  row: Pick<BridgeGrant, "sourceType" | "sourceId">,
  snapshot: BridgeSnapshot,
) {
  return (
    row.sourceType === "rails_account_subscription" &&
    snapshot.mappedSourceIds.includes(row.sourceId)
  );
}
export function validateBridgeCustody(inputs: BridgeInputs, exportedAt: string) {
  if (!inputs.key) throw new Error("bridge suppression key missing");
  const pending = pendingSchema.parse(inputs.pending);
  const open = openSchema.parse(inputs.open);
  const exhausted = exhaustedSchema.parse(inputs.exhausted);
  assertBridgeFresh(exhausted.capturedAt, inputs.now, inputs.maxAgeMs);
  if (Date.parse(exhausted.capturedAt) > Date.parse(exportedAt))
    throw new Error("exhausted retry capture is later than Rails snapshot");
  if (
    new Set(exhausted.pairs.map((pair) => pair.stripeSubscriptionId)).size !==
      exhausted.pairs.length ||
    new Set(exhausted.pairs.map((pair) => pair.railsAccountSubscriptionId)).size !==
      exhausted.pairs.length
  )
    throw new Error("ambiguous exhausted retry binding");
  assertBridgeFresh(pending.generatedAt, inputs.now, Math.min(inputs.maxAgeMs, 300_000));
  assertBridgeFresh(open.generatedAt, inputs.now, Math.min(inputs.maxAgeMs, 300_000));
}
export async function validateBridgeInputs(
  snapshot: BridgeSnapshot,
  inputs: BridgeInputs,
  exportedAt: string,
) {
  validateBridgeCustody(inputs, exportedAt);
  await sequenceBridge(canariesSchema.parse(inputs.canaries), async (probe) => {
    if (
      (await suppressionHmac(probe.email, inputs.key)) !== probe.hmac ||
      !snapshot.suppressionHmacs.includes(probe.hmac)
    )
      throw new Error("suppression canary preflight failed");
  });
}
export async function bridgeExclusion(
  email: string,
  snapshot: BridgeSnapshot,
  inputs: BridgeInputs,
  sets?: {
    suppression: ReadonlySet<string>;
    pending: ReadonlySet<string>;
    open: ReadonlySet<string>;
  },
  railsUserId?: string,
): Promise<BridgeBucket | null> {
  if (!normalizeSuppressionEmail(email)) return "unmatched";
  const hmac = await suppressionHmac(email, inputs.key);
  if (sets ? sets.suppression.has(hmac) : snapshot.suppressionHmacs.includes(hmac)) {
    const lifted =
      railsUserId &&
      snapshot.accountLifts?.some(
        (row) =>
          row.hmac === hmac &&
          row.railsReturnedUserId === railsUserId &&
          Number.isFinite(Date.parse(row.liftedAt)) &&
          Date.parse(row.liftedAt) <= inputs.now &&
          Number.isFinite(Date.parse(row.railsReturnedAt)) &&
          Date.parse(row.railsReturnedAt) <= inputs.now &&
          (row.reErasedAt === null ||
            (Number.isFinite(Date.parse(row.reErasedAt)) &&
              Date.parse(row.reErasedAt) < Date.parse(row.liftedAt) &&
              Date.parse(row.reErasedAt) < Date.parse(row.railsReturnedAt))),
      );
    if (!lifted) return "excluded-suppressed";
  }
  if (sets ? sets.pending.has(hmac) : inputs.pending.hmacs.includes(hmac))
    return "excluded-pending";
  if (sets ? sets.open.has(hmac) : inputs.open.hmacs.includes(hmac)) return "excluded-open";
  return null;
}
// Rails DeleteUserService writes user_<id>_<8 hex>@example.com, not a real
// address. Reject that shape even when an old CB import copied the scrubbed email.
const railsScrubbedEmail = /^user_\d+_[0-9a-f]{8}@example\.com$/;
/** Both keys must agree; no email-only linking, email sync, or guessed scrub recovery. */
export function bridgeBinding(
  user: BridgeUser,
  rails: RailsAccessExport,
  sourceIndex?: ReadonlyMap<string, readonly RailsUser[]>,
): BridgeBucket | null {
  if (!user.legacyRailsUserId || isErasureSentinelUser(user)) return "unmatched";
  const candidates =
    sourceIndex?.get(user.legacyRailsUserId) ??
    (sourceIndex ? [] : rails.users.filter((row) => row.railsUserId === user.legacyRailsUserId));
  if (candidates.length > 1) return "ambiguous";
  const source = candidates[0];
  if (
    !source ||
    !source.email ||
    !normalizeSuppressionEmail(source.email) ||
    railsScrubbedEmail.test(normalizeSuppressionEmail(source.email)) ||
    normalizeSuppressionEmail(source.email) !== normalizeSuppressionEmail(user.email) ||
    source.isBanned
  )
    return "unmatched";
  return null;
}
function bridgeProjection(
  rails: RailsAccessExport,
  identities: ReadonlyMap<string, IdentityOutcome>,
  now: number,
  existing: ReadonlyMap<string, readonly BridgeGrant[]>,
) {
  // The import closes a legacy grant when an account grant pays for the same
  // plan. Never write it back; one that is still live is the import's to close.
  const legacy = splitLegacyByAccountGrant(rails, now, {
    rowState: (entitlementId) => {
      const rows = existing.get(entitlementId) ?? [];
      if (rows.length === 0) return "none";
      return rows.some((row) => row.deletedAt === null) ? "live" : "closed";
    },
    handedOver: [],
  });
  const stillLive = legacy.covered.filter(({ entry }) =>
    (existing.get(entry.entitlementId) ?? []).some((row) => row.deletedAt === null),
  );
  const backing = partitionBackingGrants(
    [...legacy.rest, ...stillLive.map(({ grant }) => grant)],
    railsProEligible(rails),
    now,
  );
  return buildExpectedProjection(
    { ...rails, backingGrants: backing.live },
    identities,
    [],
    new Map(),
    now,
  );
}
export function directGrant(
  row: ExpectedEntitlement,
  existing: ReadonlyMap<string, readonly BridgeGrant[]>,
): BridgeGrant {
  const current = existing.get(row.id)?.[0];
  // New seats must not grant their whole organization through the access query.
  // Existing rows retain their scope; shared-member safety is checked separately.
  const subjectOnly =
    row.organizationMembershipId !== null && (!current || current.organizationId === null);
  return {
    id: row.id,
    entitlementType: row.entitlementType,
    userId: row.userId,
    organizationId: subjectOnly ? null : row.organizationId,
    organizationMembershipId: row.organizationMembershipId,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    metadata: subjectOnly
      ? { ...row.metadata, bridgeOrganizationId: row.organizationId }
      : row.metadata,
    expiresAt: row.expiresAt,
    deletedAt: null,
  };
}
export function exactMembership(
  row: BridgeGrant,
  index: {
    memberships: ReadonlyMap<string, BridgeSnapshot["memberships"]>;
    subscriptions: ReadonlyMap<string, RailsAccessExport["subscriptions"]>;
    organizationIds: ReadonlySet<string>;
  },
) {
  if (row.organizationMembershipId === null) return row.organizationId === null;
  const organizationId = row.organizationId ?? row.metadata["bridgeOrganizationId"];
  if (typeof organizationId !== "string" || !index.organizationIds.has(organizationId))
    return false;
  const members = index.memberships.get(row.organizationMembershipId) ?? [];
  const member = members[0];
  const subs = index.subscriptions.get(row.sourceId) ?? [];
  const sub = subs.length === 1 ? subs[0] : undefined;
  return (
    members.length === 1 &&
    member !== undefined &&
    sub !== undefined &&
    member.userId === row.userId &&
    member.organizationId === organizationId &&
    member.fields["legacyRailsUserId"] === row.metadata["railsUserId"] &&
    member.fields["legacyRailsAccountId"] === sub.railsAccountId
  );
}
export async function analyzeBridge(
  rails: RailsAccessExport,
  snapshot: BridgeSnapshot,
  inputs: BridgeInputs,
) {
  assertBridgeFresh(rails.manifest.exportedAt, inputs.now, inputs.maxAgeMs);
  if (rails.subscriptions.some((sub) => !/^[1-9]\d*$/.test(sub.railsAccountSubscriptionId)))
    throw new Error("noncanonical Rails subscription source id");
  await validateBridgeInputs(snapshot, inputs, rails.manifest.exportedAt);
  const emails = [
    ...new Set([
      ...snapshot.users.map((user) => user.email),
      ...rails.users.flatMap((user) => (user.email ? [user.email] : [])),
    ]),
  ];
  const sets = {
    suppression: new Set(snapshot.suppressionHmacs),
    pending: new Set(inputs.pending.hmacs),
    open: new Set(inputs.open.hmacs),
  };
  const identityByEmail = indexBridgeRows(snapshot.users, (user) =>
    normalizeSuppressionEmail(user.email),
  );
  const exclusions = new Map(
    await sequenceBridge(emails, async (email) => {
      const bindings = identityByEmail.get(normalizeSuppressionEmail(email)) ?? [];
      const source =
        bindings.length === 1 ? (bindings[0]?.legacyRailsUserId ?? undefined) : undefined;
      return [email, await bridgeExclusion(email, snapshot, inputs, sets, source)] as const;
    }),
  );
  const counts = emptyBridgeCounts();
  const held: BridgeHeld[] = [];
  const eligible = new Map<string, BridgeUser>();
  const outcomes = new Map<string, IdentityOutcome>();
  const excluded = new Map<string, BridgeBucket>();
  const byRails = indexBridgeRows(
    snapshot.users.filter((user) => user.legacyRailsUserId !== null),
    (user) => user.legacyRailsUserId ?? "",
  );
  const sourceIndex = indexBridgeRows(rails.users, (user) => user.railsUserId);
  const hold = (user: BridgeUser, reason: BridgeBucket) => {
    counts[reason]++;
    excluded.set(user.id, reason);
    held.push({ userId: user.id, railsUserId: user.legacyRailsUserId, email: user.email, reason });
  };
  for (const user of snapshot.users) {
    // Unbound CB-native people are outside refresh scope; the alarm still
    // checks them for suppression. Source-only Rails people are held below.
    if (!user.legacyRailsUserId) continue;
    const exclusion = exclusions.get(user.email) ?? null;
    const binding = bridgeBinding(user, rails, sourceIndex);
    if (exclusion) {
      hold(user, exclusion);
      continue;
    }
    if (binding) {
      hold(user, binding);
      continue;
    }
    const railsId = user.legacyRailsUserId;
    if (!railsId) throw new Error("bridge binding invariant");
    if (byRails.get(railsId)?.length !== 1) {
      hold(user, "ambiguous");
      continue;
    }
    eligible.set(user.id, user);
    outcomes.set(railsId, {
      kind: "matched",
      userId: user.id,
      emailUpdate: null,
      emailHeld: false,
    });
  }
  // Source-only people are explicit held subjects, never creates or email links.
  for (const source of rails.users) {
    if (byRails.has(source.railsUserId)) continue;
    const reason =
      source.email && normalizeSuppressionEmail(source.email)
        ? (exclusions.get(source.email) ?? "unmatched")
        : "unmatched";
    counts[reason]++;
    held.push({ userId: null, railsUserId: source.railsUserId, email: source.email, reason });
  }
  const existing = indexBridgeRows(snapshot.entitlements, (row) => row.id);
  const projection = bridgeProjection(rails, outcomes, inputs.now, existing);
  const exhaustedSources = new Set(
    inputs.exhausted.pairs.map((pair) => pair.railsAccountSubscriptionId),
  );
  const paidRailsUsers = new Set(
    rails.subscriptions
      .filter(
        (sub) =>
          subscriptionPaidThrough(sub, inputs.now) &&
          !exhaustedSources.has(sub.railsAccountSubscriptionId),
      )
      .flatMap((sub) =>
        sub.members.filter((member) => member.hasMemberRole).map((member) => member.railsUserId),
      ),
  );
  const candidateSources = new Set(
    rails.subscriptions.map((sub) => sub.railsAccountSubscriptionId),
  );
  const exhaustedOutsideScope = [...exhaustedSources].filter(
    (source) => !candidateSources.has(source),
  ).length;
  const desired = [...projection.entitlements.values()]
    .filter((row) => row.userId !== null)
    .map((row) => directGrant(row, existing));
  const payingSeats = new Set(
    desired
      .filter(
        (row) =>
          row.sourceType === "rails_account_subscription" && !exhaustedSources.has(row.sourceId),
      )
      .map((row) => JSON.stringify([row.userId, row.sourceId])),
  );
  const flaggedByOrg = indexBridgeRows(
    snapshot.memberships.filter(
      (member) => member.organizationId !== null && membershipGrants(member),
    ),
    (member) => member.organizationId ?? "",
  );
  const seatIndex = indexBridgeRows(desired, (row) => JSON.stringify([row.userId, row.sourceId]));
  const currentSeatIndex = indexBridgeRows(snapshot.entitlements, (row) => row.id);
  const memberScope = {
    memberships: indexBridgeRows(snapshot.memberships, (member) => member.id),
    subscriptions: indexBridgeRows(rails.subscriptions, (sub) => sub.railsAccountSubscriptionId),
    organizationIds: new Set(snapshot.organizationIds),
  };
  const sharedUnsafe = (row: BridgeGrant) =>
    row.organizationId !== null &&
    (bridgeWriterOwned(row, snapshot) ||
      (flaggedByOrg.get(row.organizationId) ?? []).some((member) => {
        if (
          !eligible.has(member.userId) ||
          !payingSeats.has(JSON.stringify([member.userId, row.sourceId]))
        )
          return true;
        const expectedSeat = (
          seatIndex.get(JSON.stringify([member.userId, row.sourceId])) ?? []
        ).find((seat) => seat.organizationMembershipId === member.id);
        if (!expectedSeat || !exactMembership(expectedSeat, memberScope)) return true;
        const currentSeats = currentSeatIndex.get(expectedSeat.id) ?? [];
        const currentSeat = currentSeats[0];
        return (
          currentSeats.length !== 1 ||
          !currentSeat ||
          currentSeat.deletedAt !== null ||
          !sameIdentity(expectedSeat, currentSeat) ||
          !sameAccessScope(expectedSeat, currentSeat) ||
          (currentSeat.metadata["bridgeOrganizationId"] !== undefined &&
            currentSeat.metadata["bridgeOrganizationId"] !==
              (expectedSeat.organizationId ?? expectedSeat.metadata["bridgeOrganizationId"])) ||
          !exactMembership(currentSeat, memberScope)
        );
      }));
  const mappedExpiringWriterOff = snapshot.writerEnabled
    ? 0
    : snapshot.entitlements.filter(
        (row) =>
          bridgeWriterOwned(row, snapshot) &&
          row.deletedAt === null &&
          row.expiresAt !== null &&
          Date.parse(row.expiresAt) <= inputs.now + 7 * 86_400_000,
      ).length;
  return {
    counts,
    held,
    eligible,
    excluded,
    desired,
    mappedExpiringWriterOff,
    exclusions,
    sharedUnsafe,
    payingSeats,
    flaggedByOrg,
    exhaustedSources,
    exhaustedOutsideScope,
    paidRailsUsers,
  };
}

export async function buildBridgePlan(input: {
  rails: RailsAccessExport;
  snapshot: BridgeSnapshot;
  inputs: BridgeInputs;
  target: string;
}): Promise<BridgeDraft> {
  const { rails, snapshot, inputs } = input;
  const analysis = await analyzeBridge(rails, snapshot, inputs);
  const { counts, held, eligible, desired } = analysis;
  const ops: BridgeDraft["ops"] = [];
  const desiredIds = new Set(desired.map((row) => row.id));
  const skipped = new Set<string>();
  const grantsById = indexBridgeRows(snapshot.entitlements, (row) => row.id);
  const would: BridgeWould[] = [];
  const membershipIndex = {
    memberships: indexBridgeRows(snapshot.memberships, (row) => row.id),
    subscriptions: indexBridgeRows(rails.subscriptions, (row) => row.railsAccountSubscriptionId),
    organizationIds: new Set(snapshot.organizationIds),
  };
  const ambiguous = (user: BridgeUser) => {
    counts.ambiguous++;
    held.push({
      railsUserId: user.legacyRailsUserId,
      userId: user.id,
      email: user.email,
      reason: "ambiguous",
    });
  };
  for (const expected of desired) {
    const user = eligible.get(expected.userId ?? "");
    if (!user || !user.legacyRailsUserId) throw new Error("bridge subject invariant");
    if (bridgeWriterOwned(expected, snapshot)) {
      skipped.add(expected.id);
      continue;
    }
    if (
      expected.sourceType === "rails_account_subscription" &&
      analysis.exhaustedSources.has(expected.sourceId)
    ) {
      counts["excluded-exhausted"]++;
      held.push({
        userId: user.id,
        railsUserId: user.legacyRailsUserId,
        email: user.email,
        reason: "excluded-exhausted",
      });
      continue;
    }
    if (!exactMembership(expected, membershipIndex)) {
      ambiguous(user);
      continue;
    }
    const matches = grantsById.get(expected.id) ?? [];
    const current = matches[0] ?? null;
    // Soft-deleted grants stay deleted. No generic UPSERT or identity reassignment.
    if (
      matches.length > 1 ||
      (current && (!sameIdentity(expected, current) || current.deletedAt !== null))
    ) {
      ambiguous(user);
      continue;
    }
    if (current && !sameAccessScope(expected, current)) {
      ambiguous(user);
      continue;
    }
    if (
      current &&
      expected.expiresAt !== null &&
      (current.expiresAt === null || Date.parse(expected.expiresAt) < Date.parse(current.expiresAt))
    ) {
      counts["would-shorten-or-end"]++;
      would.push({
        subject: { userId: user.id, railsUserId: user.legacyRailsUserId, email: user.email },
        reason: "shortening",
        before: current,
        proposedExpiresAt: expected.expiresAt,
      });
      continue;
    }
    if (current && current.expiresAt !== null && expected.expiresAt === null) {
      counts.would_become_open_ended++;
      held.push({
        userId: user.id,
        railsUserId: user.legacyRailsUserId,
        email: user.email,
        reason: "would_become_open_ended",
      });
      continue;
    }
    if (current && analysis.sharedUnsafe(current)) {
      ambiguous(user);
      continue;
    }
    if (current && sameBridgeExpiry(current.expiresAt, expected.expiresAt)) {
      counts.unchanged++;
      continue;
    }
    // Only finite-to-strictly-later finite updates. NULL is never replaced.
    const kind = current === null ? "add" : "extend";
    counts[kind]++;
    ops.push({
      kind,
      subject: { userId: user.id, railsUserId: user.legacyRailsUserId, email: user.email },
      before: current,
      after: current ? { ...current, expiresAt: expected.expiresAt } : expected,
    });
  }
  for (const current of snapshot.entitlements) {
    if (
      !sourceOwned(current) ||
      !current.userId ||
      desiredIds.has(current.id) ||
      !bridgeLive(current, inputs.now)
    )
      continue;
    const user = eligible.get(current.userId);
    if (!user || !user.legacyRailsUserId) continue;
    if (bridgeWriterOwned(current, snapshot)) {
      skipped.add(current.id);
      continue;
    }
    if (
      current.sourceType === "rails_account_subscription" &&
      analysis.exhaustedSources.has(current.sourceId)
    ) {
      counts["excluded-exhausted"]++;
      held.push({
        userId: user.id,
        railsUserId: user.legacyRailsUserId,
        email: user.email,
        reason: "excluded-exhausted",
      });
      continue;
    }
    if (current.metadata["railsUserId"] !== user.legacyRailsUserId) {
      ambiguous(user);
      continue;
    }
    counts["would-shorten-or-end"]++;
    would.push({
      subject: { userId: user.id, railsUserId: user.legacyRailsUserId, email: user.email },
      reason: "seat-removal",
      before: current,
      proposedExpiresAt: new Date(inputs.now).toISOString(),
    });
  }
  counts["writer-owned-skipped"] = skipped.size;
  ops.sort((a, b) => a.after.id.localeCompare(b.after.id));
  return {
    format: "egghead-access-bridge-plan/v2",
    target: input.target,
    exportSha256: rails.sha256,
    exportedAt: rails.manifest.exportedAt,
    generatedAt: new Date(inputs.now).toISOString(),
    maxAgeMs: inputs.maxAgeMs,
    pendingSha256: bridgeHash(canonicalBridge(inputs.pending)),
    openSha256: bridgeHash(canonicalBridge(inputs.open)),
    exhaustedSha256: bridgeHash(canonicalBridge(inputs.exhausted)),
    counts,
    mappedExpiringWriterOff: analysis.mappedExpiringWriterOff,
    exhaustedOutsideScope: analysis.exhaustedOutsideScope,
    unmatchedPaid: new Set(
      held
        .filter(
          (row) =>
            row.reason === "unmatched" &&
            row.railsUserId !== null &&
            analysis.paidRailsUsers.has(row.railsUserId),
        )
        .map((row) => row.railsUserId),
    ).size,
    ops,
    would,
    held: held.map((row) =>
      Object.assign({}, row, {
        paidSubscription: row.railsUserId !== null && analysis.paidRailsUsers.has(row.railsUserId),
      }),
    ),
  };
}

/** Counts only. Examines all grants (including shared organization reach), not just written rows. */
export async function bridgeMismatch(input: {
  rails: RailsAccessExport;
  snapshot: BridgeSnapshot;
  inputs: BridgeInputs;
}) {
  const { rails, snapshot, inputs } = input;
  const analysis = await analyzeBridge(rails, snapshot, inputs);
  let paidUnderGrant = 0;
  let wouldBecomeOpenEnded = 0;
  const individualSources = new Set(
    rails.subscriptions
      .filter(bridgeIndividualSubscription)
      .map((sub) => sub.railsAccountSubscriptionId),
  );
  const wouldShortenIds = new Set<string>();
  const grantsById = new Map(snapshot.entitlements.map((row) => [row.id, row]));
  for (const expected of analysis.desired) {
    if (
      bridgeWriterOwned(expected, snapshot) ||
      (expected.sourceType === "rails_account_subscription" &&
        analysis.exhaustedSources.has(expected.sourceId))
    )
      continue;
    const current = grantsById.get(expected.id);
    if (
      current &&
      expected.expiresAt !== null &&
      (current.expiresAt === null || Date.parse(expected.expiresAt) < Date.parse(current.expiresAt))
    )
      wouldShortenIds.add(current.id);
    if (current && current.expiresAt !== null && expected.expiresAt === null)
      wouldBecomeOpenEnded++;
    if (
      !current ||
      !sameGrantedIdentity(current, expected, individualSources) ||
      !sameAccessScope(current, expected) ||
      !bridgeLive(current, inputs.now) ||
      (expected.expiresAt === null
        ? current.expiresAt !== null
        : current.expiresAt !== null &&
          Date.parse(current.expiresAt) < Date.parse(expected.expiresAt))
    )
      paidUnderGrant++;
  }
  let suppressedGrants = 0;
  let sharedReach = 0;
  const wanted = new Set(analysis.desired.map((row) => row.id));
  const usersById = new Map(snapshot.users.map((user) => [user.id, user]));
  for (const row of snapshot.entitlements) {
    if (!bridgeLive(row, inputs.now) || row.entitlementType === "egghead_legacy_pro_quarantine")
      continue;
    const directUser = row.userId ? analysis.eligible.get(row.userId) : undefined;
    if (
      directUser &&
      sourceOwned(row) &&
      !wanted.has(row.id) &&
      row.metadata["railsUserId"] === directUser.legacyRailsUserId &&
      !bridgeWriterOwned(row, snapshot) &&
      !(
        row.sourceType === "rails_account_subscription" &&
        analysis.exhaustedSources.has(row.sourceId)
      )
    )
      wouldShortenIds.add(row.id);
    const sharedUsers = new Set(
      (analysis.flaggedByOrg.get(row.organizationId ?? "") ?? []).map((member) => member.userId),
    );
    const reached = new Set([...sharedUsers, ...(row.userId ? [row.userId] : [])]);
    for (const userId of reached) {
      const user = usersById.get(userId);
      const reason = user ? (analysis.exclusions.get(user.email) ?? null) : "unmatched";
      if (reason === "excluded-suppressed") suppressedGrants++;
      const shared = sharedUsers.has(userId);
      if (
        shared &&
        (!analysis.eligible.has(userId) ||
          (row.sourceType === "rails_account_subscription" &&
            !analysis.payingSeats.has(JSON.stringify([userId, row.sourceId]))))
      )
        sharedReach++;
      // Removed direct seats must not stay live either (except delegated writer ownership).
      if (
        !shared &&
        analysis.eligible.has(userId) &&
        sourceOwned(row) &&
        !wanted.has(row.id) &&
        !bridgeWriterOwned(row, snapshot)
      )
        sharedReach++;
    }
  }
  const alarm = paidUnderGrant > 0 || suppressedGrants > 0 || sharedReach > 0;
  return {
    alarm,
    paidUnderGrant,
    wouldShortenOrEnd: wouldShortenIds.size,
    wouldBecomeOpenEnded,
    suppressedGrants,
    sharedReach,
    mappedExpiringWriterOff: analysis.mappedExpiringWriterOff,
    exhaustedOutsideScope: analysis.exhaustedOutsideScope,
  };
}
