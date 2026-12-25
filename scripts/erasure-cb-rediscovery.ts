import type { Discovery } from "./erasure-cb-reads";
import { retainedWriterPolicies } from "./erasure-cb-model";
const rowsOf = (hits: Discovery["hits"]) => new Set(hits.map((hit) => JSON.stringify(hit.key)));
// Both ordinary apply and authenticated resume use every owned-table discovery hit.
// No policy-table filter: unmapped late copies are precisely what this backstop catches.
export function rediscoveryFindings(discovery: Discovery, erasedHashes: ReadonlySet<string>) {
  // Provider ids kept on anonymized financial rows are "reference" hits. They stay.
  const personal = discovery.hits.filter(
    (hit) => erasedHashes.has(hit.hmac) && hit.kind !== "reference",
  );
  const counts = {
    remainingEmailHits: personal.filter((hit) => hit.kind === "email").length,
    remainingUserIdHits: personal.filter((hit) => hit.kind === "user-reference").length,
    remainingWriterPersonalHits: personal.filter((hit) => retainedWriterPolicies.has(hit.table))
      .length,
    scanBlockers: discovery.blockers.length,
    remainingIdentityMatches: [...discovery.matches.values()].filter((match) =>
      erasedHashes.has(match.hmac),
    ).length,
  };
  // Where they are, for whoever has to decide what they mean: the public address
  // prefix, the table and how many rows, never a value or a row's id. A new
  // sign-in makes rows under a new account. `ofErasedAccount` counts the rows that
  // still name the deleted one, and those are never a new sign-in.
  const remaining = [...erasedHashes].toSorted().flatMap((hmac) => {
    const theirs = personal.filter((hit) => hit.hmac === hmac);
    return [...new Set(theirs.map((hit) => hit.table))].toSorted().map((table) => {
      const hits = theirs.filter((hit) => hit.table === table);
      return {
        prefix: hmac.slice(0, 16),
        table,
        rows: rowsOf(hits).size,
        ofErasedAccount: rowsOf(hits.filter((hit) => hit.erasedAccount)).size,
      };
    });
  });
  return { ...counts, remaining, unresolved: Object.values(counts).some((n) => n > 0) };
}
