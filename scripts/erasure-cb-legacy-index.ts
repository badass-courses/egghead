// The CB erasure policy for the legacy identity index (CB sign-up slice 1).
// An erased subject's index rows are deleted by the subject's Rails user id and
// by the subject's email HMAC under the INDEX key. The index key is a separate
// family from the suppression key: neither digest is ever compared with the other.
// Pure part only (no database access), so the planner can import it.
import {
  legacyIdentityHmac,
  legacyRailsIdMarker,
  normalizeLegacyIdentityEmail,
  type LegacyIdentityKey,
} from "../apps/web/src/signup/legacy-identity-hmac";
import type { RailsFacts, Row } from "./erasure-cb-model";
import { boundRailsId } from "./erasure-cb-preaxiom";
import type { Neighbour } from "./erasure-cb-shared-address";

export const LEGACY_INDEX_TABLE = "egghead_LegacyIdentityIndex";
export const LEGACY_INDEX_RUN_TABLE = "egghead_LegacyIdentityIndexRun";
export const LEGACY_INDEX_LOCK_TABLE = "egghead_LegacyIdentityIndexLock";
/** Erased-Rails-id markers: index-key digests, retained, fencing every loader batch. */
export const LEGACY_INDEX_MARKER_TABLE = "egghead_LegacyIdentityErasure";
/**
 * Key rotation purge, for the operator after a COMPLETE load under the new key:
 * deletes every row a run under another key wrote, and every row whose run is
 * unknown, keeping only the newest completed run's key generation. Run it in one
 * transaction after `SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1
 * FOR UPDATE`. The fingerprint is read from the table, so no value is handled.
 * Until it runs, every erasure pass refuses LEGACY_INDEX_KEY_MISMATCH.
 * Markers are not purged: they are re-digested under the new key before the
 * new-key load (loader --rotate-markers), so they never stop fencing.
 */
export const LEGACY_INDEX_ROTATION_PURGE_SQL =
  "DELETE i FROM egghead_LegacyIdentityIndex AS i LEFT JOIN egghead_LegacyIdentityIndexRun AS r ON r.seq = i.sourceRunSeq WHERE r.seq IS NULL OR r.keyFingerprint <> (SELECT newest.keyFingerprint FROM (SELECT run.keyFingerprint FROM egghead_LegacyIdentityIndexRun AS run WHERE run.completedAt IS NOT NULL ORDER BY run.seq DESC LIMIT 1) AS newest)";

/** The index's identity columns, mapped by this policy and by no other table. */
export const LEGACY_INDEX_IDENTITY_COLUMNS = new Set(["emailHmac", "railsUserId"]);

/**
 * What the pass may do with the index, decided once per run by the custody check:
 * - absent: the tables do not exist (production before the DDL). Nothing to erase.
 * - keyed: the index key is present and matches every stored key generation.
 * Once the tables exist the key is always required, even with no index rows:
 * every erasure writes markers, so an erasure before the first load still fences it.
 */
export type LegacyIndexAccess =
  | { readonly kind: "absent" }
  | {
      readonly kind: "keyed";
      readonly key: LegacyIdentityKey;
      readonly fingerprint: string;
      /** The pass's suppression key fingerprint, recorded under the loader lock. */
      readonly suppressionFingerprint: string;
    };

/** The values that select one subject's index rows and markers. Never in a receipt. */
export type LegacyIndexSubject = {
  readonly railsUserIds: readonly string[];
  readonly emailHmacs: readonly string[];
  /** Other accounts whose rows at these addresses stay (erasure-cb-shared-address.ts). */
  readonly stays: readonly string[];
};

/** The subject's erased-Rails-id markers, one per Rails id, sorted. */
export function legacyIndexMarkers(
  access: LegacyIndexAccess,
  subject: LegacyIndexSubject,
): Promise<string[]> {
  if (access.kind !== "keyed") return Promise.resolve([]);
  return Promise.all(subject.railsUserIds.map((id) => legacyRailsIdMarker(id, access.key))).then(
    (markers) => markers.toSorted(),
  );
}

const RAILS_ID = /^[1-9][0-9]{0,19}$/;

/**
 * Rails ids (always, keyless): the CB user's bound legacy id (both copies agree) and the Rails
 * evidence's resolved id. Conflicting ids already hold the subject
 * (AUTHORITY_SOURCE_CONFLICT), so both are safe to delete by.
 * Emails (keyed only): the CB user's address and every raw address the census
 * matched, each digested under the index key with the index normaliser.
 * Neighbours: another old account of the same person adds its Rails id. One that
 * isn't theirs keeps its rows.
 */
export async function legacyIndexSubject(
  access: LegacyIndexAccess,
  input: {
    user: Row | undefined;
    rawEmails: readonly string[];
    rail: RailsFacts | undefined;
    neighbours?: readonly Neighbour[];
  },
): Promise<LegacyIndexSubject> {
  // Rails ids need no key, so they are sealed even with the index absent. If the
  // DDL lands mid-pass the readback refuses rather than trusting them alone.
  const railsUserIds = new Set<string>();
  const bound = input.user ? boundRailsId(input.user) : null;
  if (bound !== null && RAILS_ID.test(bound)) railsUserIds.add(bound);
  const resolved = input.rail?.resolvedRailsUserId;
  if (typeof resolved === "string" && RAILS_ID.test(resolved)) railsUserIds.add(resolved);
  if (access.kind !== "keyed")
    return { railsUserIds: [...railsUserIds].toSorted(), emailHmacs: [], stays: [] };
  const neighbours = input.neighbours ?? [];
  for (const { goes, railsUserId } of neighbours)
    if (goes === "account") railsUserIds.add(railsUserId);
  const emails = new Set<string>();
  const userEmail = input.user?.["email"];
  for (const raw of [typeof userEmail === "string" ? userEmail : "", ...input.rawEmails]) {
    const normalized = normalizeLegacyIdentityEmail(raw);
    if (normalized) emails.add(normalized);
  }
  const emailHmacs = await Promise.all(
    [...emails].map((email) => legacyIdentityHmac(email, access.key)),
  );
  return {
    railsUserIds: [...railsUserIds].toSorted(),
    emailHmacs: [...new Set(emailHmacs)].toSorted(),
    stays: neighbours
      .filter(({ goes }) => goes === "nothing")
      .map(({ railsUserId }) => railsUserId)
      .toSorted(),
  };
}

/** A stored row's Rails id: the driver gives a big number as text or as a number. */
export const railsIdOf = (row: Row) => {
  const id = row["railsUserId"];
  return typeof id === "string" ? id : typeof id === "number" ? `${id}` : "";
};

/** A stored index row goes with the subject by Rails id, or by index-key email HMAC
 * unless it is another account's that stays. */
export function legacyIndexRowMatches(row: Row, subject: LegacyIndexSubject): boolean {
  const railsUserId = railsIdOf(row);
  const emailHmac = row["emailHmac"];
  return (
    subject.railsUserIds.includes(railsUserId) ||
    (typeof emailHmac === "string" &&
      subject.emailHmacs.includes(emailHmac) &&
      !subject.stays.includes(railsUserId))
  );
}
