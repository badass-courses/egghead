import type { Discovery } from "./erasure-cb-reads";
import { retainedWriterPolicies } from "./erasure-cb-model";
// Both ordinary apply and authenticated resume use every owned-table discovery hit.
// No policy-table filter: unmapped late copies are precisely what this backstop catches.
export function rediscoveryFindings(discovery: Discovery, erasedHashes: ReadonlySet<string>) {
  const personal = discovery.hits.filter((hit) => erasedHashes.has(hit.hmac));
  const counts = {
    remainingEmailHits: personal.filter((hit) => hit.kind === "email").length,
    remainingUserIdHits: personal.filter((hit) => hit.kind === "user-reference").length,
    remainingWriterPersonalHits: personal.filter(
      (hit) =>
        retainedWriterPolicies.has(hit.table) &&
        (hit.kind === "email" || hit.kind === "user-reference"),
    ).length,
    scanBlockers: discovery.blockers.length,
    remainingIdentityMatches: [...discovery.matches.values()].filter((match) =>
      erasedHashes.has(match.hmac),
    ).length,
  };
  return { ...counts, unresolved: Object.values(counts).some((n) => n > 0) };
}
