// Synthetic completed-episode authority for transport/association fixtures.
// Live authority must come from collectAuthority, never this helper.
import {
  authoritySchema,
  authorityQueries,
  AUTHORITY_START,
  AUTHORITY_POLICY,
} from "../../erasure-cb-authority-contract";
import { sha } from "../../erasure-cb-model";
export function fixtureAuthority(input: {
  candidateBytes: string;
  records: { hmac: string; erasedAt: string }[];
  candidateCount: number;
}) {
  const endTime = "2026-12-02T18:00:00.000Z";
  const queries = authorityQueries(endTime);
  const descriptor = {
    dataset: "egghead-rails",
    apiHost: "api.axiom.co",
    ...queries,
    startTime: AUTHORITY_START,
    endTime,
  };
  const querySha256 = sha(JSON.stringify(descriptor));
  return (
    JSON.stringify(
      authoritySchema.parse({
        version: 2,
        approval: `axiom-query:${querySha256}`,
        receipt: {
          version: 2,
          policy: AUTHORITY_POLICY,
          ...descriptor,
          querySha256,
          candidateSha256: sha(input.candidateBytes),
          rowCount: input.records.length * 2,
          no_email: 0,
          matchedEvents: input.records.length,
          authorityRecords: input.records.length,
          held: {
            noCompletedDeletion: input.candidateCount - input.records.length,
            uncompletedLatestStart: 0,
            conflictingUserIds: 0,
            ambiguousStarts: 0,
            missingUserId: 0,
          },
        },
        records: input.records.map((record) => ({
          ...record,
          completedAt: new Date(Date.parse(record.erasedAt) + 1000).toISOString(),
          source: "axiom-completed-deletion-start",
        })),
      }),
    ) + "\n"
  );
}
