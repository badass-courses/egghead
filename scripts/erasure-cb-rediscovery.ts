import { date } from "./erasure-cb-date";
import type { Discovery, Hit } from "./erasure-cb-reads";
import { retainedWriterPolicies, type Change } from "./erasure-cb-model";

/** What a new sign-in leaves behind. A row anywhere else is never explained by one. */
const SIGN_IN_TABLES = new Set([
  "egghead_VerificationToken",
  "egghead_User",
  "egghead_Session",
  "egghead_Account",
  "egghead_ResourceProgress",
]);
/** The delete has the database's time, but the app dates many rows by its own
 * clock, and that can be ahead. A row from the first minute could be older. */
const DOUBT_MS = 60000;

const rowOf = (hit: Hit) => JSON.stringify(hit.key);
const rowsOf = (hits: Hit[]) => new Set(hits.map(rowOf));

/** A deleted person, as the scans after the delete have to look for them. */
export const erasedSubject = (person: { id: string; hmac: string; changes: Change[] }) => ({
  id: person.id,
  hmac: person.hmac,
  memberships: person.changes.flatMap((change) =>
    change.table === "egghead_OrganizationMembership" &&
    change.set === null &&
    typeof change.key["id"] === "string"
      ? [change.key["id"]]
      : [],
  ),
});

/** Which of these rows were made after the delete. No date, or no delete time, is a no. */
function madeAfter(hits: Hit[], committedAt: string | null) {
  const committed = date(committedAt);
  const later = (hit: Hit) => {
    const made = date(hit.createdAt);
    return committed !== null && made !== null && made > committed + DOUBT_MS;
  };
  // A session or a linked login has no date of its own. It is as new as its account.
  const accounts = new Set(
    hits.filter((hit) => hit.table === "egghead_User" && later(hit)).map((hit) => hit.owner),
  );
  return (hit: Hit) =>
    hit.createdAt === undefined ? hit.owner !== undefined && accounts.has(hit.owner) : later(hit);
}

// Both ordinary apply and authenticated resume use every owned-table discovery hit.
// No policy-table filter: unmapped late copies are precisely what this backstop catches.
export function rediscoveryFindings(
  discovery: Discovery,
  /** The address hash of everyone deleted, and when, on the database's clock. */
  erased: ReadonlyMap<string, string | null>,
) {
  // Provider ids kept on anonymized financial rows are "reference" hits. They stay.
  const personal = discovery.hits.filter((hit) => erased.has(hit.hmac) && hit.kind !== "reference");
  const counts = {
    remainingEmailHits: personal.filter((hit) => hit.kind === "email").length,
    remainingUserIdHits: personal.filter((hit) => hit.kind === "user-reference").length,
    remainingWriterPersonalHits: personal.filter((hit) => retainedWriterPolicies.has(hit.table))
      .length,
    scanBlockers: discovery.blockers.length,
    remainingIdentityMatches: [...discovery.matches.values()].filter((match) =>
      erased.has(match.hmac),
    ).length,
  };
  // Where they are: the public address prefix, the table and how many rows, never
  // a value or a row's id. `ofErasedAccount` still name the deleted account or a
  // membership of it. `notAfterDelete` can't be shown to be newer than the delete.
  const people = [...erased].toSorted(([a], [b]) => a.localeCompare(b));
  const remaining = people.flatMap(([hmac, committedAt]) => {
    const theirs = personal.filter((hit) => hit.hmac === hmac);
    const isNew = madeAfter(theirs, committedAt);
    return [...new Set(theirs.map((hit) => hit.table))].toSorted().map((table) => {
      const hits = theirs.filter((hit) => hit.table === table);
      return {
        prefix: hmac.slice(0, 16),
        table,
        rows: rowsOf(hits).size,
        ofErasedAccount: rowsOf(hits.filter((hit) => hit.erasedAccount)).size,
        notAfterDelete: rowsOf(hits.filter((hit) => !isNew(hit))).size,
      };
    });
  });
  return { ...counts, remaining, unresolved: Object.values(counts).some((n) => n > 0) };
}

/** Everything left for this address was made by a new sign-in, or nothing is left. */
export const onlyNewSignIn = (
  remaining: ReturnType<typeof rediscoveryFindings>["remaining"],
  prefix: string,
) =>
  remaining
    .filter((entry) => entry.prefix === prefix)
    .every(
      (entry) =>
        SIGN_IN_TABLES.has(entry.table) &&
        entry.ofErasedAccount === 0 &&
        entry.notAfterDelete === 0,
    );
