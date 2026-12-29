// People the access import leaves alone, because an address of theirs is on the
// block list (`egghead_ErasureSuppression`): somebody asked for that account to be
// deleted. The import must not bring them back, and one of them must not stop
// everybody else either. So the plan holds them by name from the start.
//
// No database here: the store reads the rows.
import {
  createSuppressionCheck,
  normalizeSuppressionEmail,
  suppressionHmac,
} from "@egghead/core/erasure-suppression";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { suppressionKeyFingerprint } from "../signup/legacy-identity-hmac";
import { storedLiftOpensFor, type StoredLift } from "./account-lift";

export interface BlockedPeople {
  /** False: there was no key to look anybody up with, so the lists say nothing. */
  readonly checked: boolean;
  /**
   * Rails ids with a blocked address: the one in Rails, or the one of a CourseBuilder
   * account of theirs. A lift for exactly that Rails account opens an address again.
   */
  readonly railsUserIds: readonly string[];
  /** Rails ids on the block list whose every address is lifted for them. */
  readonly liftedRailsUserIds: readonly string[];
  /** Everything on the list. A lifted entry counts: it still blocks every other Rails account. */
  readonly entries: number;
  /** Tells one key from another and nothing else. Null without a key. */
  readonly keyMark: string | null;
}

export const BLOCK_LIST_NOT_CHECKED: BlockedPeople = {
  checked: false,
  railsUserIds: [],
  liftedRailsUserIds: [],
  entries: 0,
  keyMark: null,
};
export const NOBODY_BLOCKED: BlockedPeople = { ...BLOCK_LIST_NOT_CHECKED, checked: true };

/** The start of the same fingerprint the erasure pass keeps in the database. */
export async function blockListKeyMark(key: string): Promise<string> {
  return (await suppressionKeyFingerprint(key)).slice(0, 16);
}

/**
 * The list has entries and nobody in the whole export is on it. With another key than the
 * list was written with it looks exactly like this, and people on it would be let in.
 */
export function noneMatches(blocked: BlockedPeople): boolean {
  return (
    blocked.checked &&
    blocked.entries > 0 &&
    blocked.railsUserIds.length + blocked.liftedRailsUserIds.length === 0
  );
}

/** Rails writes `user_<id>_<8 hex>@example.com` over a deleted user's address. */
export function isRailsScrubbedEmail(email: string): boolean {
  return /^user_\d+_[0-9a-f]{8}@example\.com$/.test(normalizeSuppressionEmail(email));
}
/** The address Rails left behind for this very account when it deleted it. */
export function isRailsScrubbedEmailOf(email: string, railsUserId: string): boolean {
  return (
    isRailsScrubbedEmail(email) &&
    normalizeSuppressionEmail(email).startsWith(`user_${railsUserId}_`)
  );
}
/** What an erasure leaves in place of an address, here or in Rails. The block list has neither. */
export function isEmptiedAddress(email: string | null): boolean {
  return email !== null && (isErasureSentinelUser({ email }) || isRailsScrubbedEmail(email));
}

/** An account that an erasure emptied, or the one that keeps the rows of erased people. */
export function isEmptiedAccount(user: { readonly id: string; readonly email: string }): boolean {
  return isErasureSentinelUser(user) || isEmptiedAddress(user.email);
}

export type BlockListRow = StoredLift & { readonly hmac: string };
type Verdict = "clear" | "lifted" | "blocked";

/** What the block list says about an address, for one Rails account. */
export function blockListLookup(rows: readonly BlockListRow[], key: string, now: number) {
  const byHmac = new Map(rows.map((row) => [row.hmac, row]));
  // One key import for everybody; almost nobody is listed and needs the second look.
  const listed = createSuppressionCheck({
    purpose: "import",
    key: () => key,
    contains: async (hmac) => byHmac.has(hmac),
  });
  return async (email: string, railsUserId: string | null): Promise<Verdict> => {
    if (!(await listed(email))) return "clear";
    const row = byHmac.get(await suppressionHmac(email, key));
    return row !== undefined && storedLiftOpensFor(row, railsUserId, now) ? "lifted" : "blocked";
  };
}

export async function findBlocked(
  people: readonly { readonly railsUserId: string; readonly emails: readonly (string | null)[] }[],
  lookup: ReturnType<typeof blockListLookup>,
): Promise<Pick<BlockedPeople, "checked" | "railsUserIds" | "liftedRailsUserIds">> {
  const verdicts = await Promise.all(
    people.map(async ({ railsUserId, emails }) => {
      // A missing address is no evidence of anything: the planner holds those people itself.
      const known = [...new Set(emails)].filter(
        (email): email is string => email !== null && normalizeSuppressionEmail(email) !== "",
      );
      const found = await Promise.all(known.map((email) => lookup(email, railsUserId)));
      const verdict: Verdict = found.includes("blocked")
        ? "blocked"
        : found.includes("lifted")
          ? "lifted"
          : "clear";
      return { railsUserId, verdict };
    }),
  );
  const idsOf = (wanted: Verdict) =>
    verdicts
      .flatMap(({ railsUserId, verdict }) => (verdict === wanted ? [railsUserId] : []))
      .toSorted((a, b) => Number(a) - Number(b));
  return { checked: true, railsUserIds: idsOf("blocked"), liftedRailsUserIds: idsOf("lifted") };
}
