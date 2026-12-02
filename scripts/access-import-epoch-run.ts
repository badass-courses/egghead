import {
  compileLiftImportEpoch,
  createSuppressionDigester,
  normalizeSuppressionEmail,
  type ImportEpochCheck,
} from "@egghead/core/erasure-suppression";
import {
  emailKeyFor,
  type CbSnapshot,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import type { AccessImportEpochPolicy } from "../apps/web/src/access/erasure-import-epoch";
import type { AccessReportPrivacy } from "./access-report-privacy";

function combine(checks: readonly ImportEpochCheck[]): ImportEpochCheck {
  const unique = [...new Set(checks)];
  return (createdAt) => unique.some((check) => check(createdAt));
}

function indexCandidates(pairs: readonly (readonly [string, string])[]) {
  const result = new Map<string, Set<string>>();
  for (const [key, id] of pairs) {
    const ids = result.get(key) ?? new Set<string>();
    ids.add(id);
    result.set(key, ids);
  }
  return result;
}

/** Compile one run's address evidence. The original key/normalization is reused;
 * neither digests nor key bytes become plan options, receipts or stdout.
 * Matching indexes only restrict privacy here. They never create/link an identity.
 */
export async function accessImportEpochContext(input: {
  key: string;
  rows: readonly { hmac: string; liftedAt: string | Date | null }[];
  source: RailsAccessExport;
  snapshot: CbSnapshot;
  reference: (domain: string, value: string) => string;
}): Promise<{ policy: AccessImportEpochPolicy; reportPrivacy: AccessReportPrivacy }> {
  const hashes = new Set(input.rows.map((row) => row.hmac));
  if (hashes.size !== input.rows.length) throw new Error("Duplicate suppression snapshot identity");
  const lifted = new Map(
    input.rows.flatMap((row) =>
      row.liftedAt === null ? [] : [[row.hmac, compileLiftImportEpoch(row.liftedAt)] as const],
    ),
  );
  const digest = createSuppressionDigester(input.key);
  const digests = new Map<string, Promise<string>>();
  const identity = async (email: string | null) => {
    const normalized = normalizeSuppressionEmail(email ?? "");
    if (!normalized) return { private: false, epoch: undefined };
    let pending = digests.get(normalized);
    if (!pending) {
      pending = digest(normalized);
      digests.set(normalized, pending);
    }
    const hash = await pending;
    return { private: hashes.has(hash), epoch: lifted.get(hash) };
  };
  const sourcePrivate = new Set<string>();
  const cbPrivate = new Set<string>();
  const cbChecks = new Map<string, ImportEpochCheck[]>();
  const subjects = new Map(
    [...input.snapshot.users, ...(input.snapshot.privacySubjects ?? [])].map((user) => [
      user.id,
      user,
    ]),
  );
  await [...subjects.values()].reduce<Promise<void>>(
    (previous, user) =>
      previous.then(async () => {
        const fact = await identity(user.email);
        if (fact.private) cbPrivate.add(user.id);
        if (fact.epoch) cbChecks.set(user.id, [fact.epoch]);
        return undefined;
      }),
    Promise.resolve(),
  );
  // Same legacy-first/collation-aware index as the ordinary matcher. Unlike
  // that matcher, duplicate candidates are all restricted, never given authority.
  const keyFor = emailKeyFor(input.snapshot);
  const byLegacy = indexCandidates(
    input.snapshot.users.flatMap((user) =>
      user.legacyRailsUserId ? [[user.legacyRailsUserId, user.id] as const] : [],
    ),
  );
  const byEmail = indexCandidates(
    input.snapshot.users.flatMap((user) =>
      [user.email, ...user.matchedExportEmails].map((email) => [keyFor(email), user.id] as const),
    ),
  );
  const relationships = new Map<string, readonly string[]>();
  const sourceOwn = new Map<string, ImportEpochCheck>();
  await input.source.users.reduce<Promise<void>>(
    (previous, user) =>
      previous.then(async () => {
        const fact = await identity(user.email);
        if (fact.private) sourcePrivate.add(user.railsUserId);
        if (fact.epoch) sourceOwn.set(user.railsUserId, fact.epoch);
        const targets = [
          ...(byLegacy.get(user.railsUserId) ??
            (user.email ? byEmail.get(keyFor(user.email)) : undefined) ??
            []),
        ];
        relationships.set(user.railsUserId, targets);
        for (const target of targets) {
          if (fact.private) cbPrivate.add(target);
          if (fact.epoch) cbChecks.set(target, [...(cbChecks.get(target) ?? []), fact.epoch]);
        }
        return undefined;
      }),
    Promise.resolve(),
  );
  const byCbUserId = new Map([...cbChecks].map(([id, checks]) => [id, combine(checks)]));
  const byRailsUserId = new Map(sourceOwn);
  for (const [id, targets] of relationships) {
    if (targets.some((target) => cbPrivate.has(target))) sourcePrivate.add(id);
    const checks = targets.flatMap((target) => {
      const check = byCbUserId.get(target);
      return check ? [check] : [];
    });
    const own = sourceOwn.get(id);
    if (checks.length) byRailsUserId.set(id, combine(own ? [own, ...checks] : checks));
  }
  // Privacy-only legacy bindings also redact orphan/source diagnostics. These
  // subjects never enter the ordinary matching inventory.
  for (const user of subjects.values())
    if (cbPrivate.has(user.id) && user.legacyRailsUserId) sourcePrivate.add(user.legacyRailsUserId);
  return {
    policy: { byRailsUserId, byCbUserId },
    reportPrivacy: {
      railsUserIds: sourcePrivate,
      cbUserIds: cbPrivate,
      reference: input.reference,
    },
  };
}
