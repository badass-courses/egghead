import { z } from "zod";
import {
  axiomAuthoritySchema,
  authoritySchema,
  authorityReceiptSchema,
  canonicalAuthorityBytes,
  custodyEraseInputSchema,
  CUSTODY_AUTHORITY_POLICY,
  resolveCustodyAuthority,
} from "./erasure-cb-authority-contract";
import { candidateHandoffSchema, transportSha } from "./erasure-cb-transport";
import { refuse } from "./erasure-cb-evidence";

export function mergeCustodyAuthority(input: {
  axiom: z.infer<typeof axiomAuthoritySchema>;
  candidateBytes: string;
  custodyBytes: string;
  custodySha256: string;
}) {
  if (transportSha(input.custodyBytes) !== input.custodySha256)
    refuse("CUSTODY_RECEIPT_PIN_MISMATCH");
  const custody = custodyEraseInputSchema.parse(JSON.parse(input.custodyBytes));
  if (input.custodyBytes !== canonicalAuthorityBytes(custody))
    refuse("CUSTODY_RECEIPT_NONCANONICAL");
  const candidates = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes));
  if (input.axiom.receipt.candidateSha256 !== transportSha(input.candidateBytes))
    refuse("AUTHORITY_RECEIPT_CANDIDATE_MISMATCH");
  if (custody.records.some((record) => !candidates.hmacs.includes(record.hmac)))
    refuse("CUSTODY_RECEIPT_OUTSIDE_CANDIDATES");
  const resolved = resolveCustodyAuthority(input.axiom, custody.records);
  const authority = authoritySchema.parse({
    version: 3,
    approval: input.axiom.approval,
    sources: { axiom: input.axiom, custody },
    records: resolved.records,
    receipt: {
      ...input.axiom.receipt,
      version: 3,
      policy: CUSTODY_AUTHORITY_POLICY,
      custodySha256: input.custodySha256,
      authorityRecords: resolved.records.length,
      authoritySources: resolved.authoritySources,
      custodyTimeBases: resolved.custodyTimeBases,
      held: resolved.held,
    },
  });
  const authorityBytes = canonicalAuthorityBytes(authority);
  const receipt = authorityReceiptSchema.parse({
    ...authority.receipt,
    authoritySha256: transportSha(authorityBytes),
  });
  return { authorityBytes, receipt };
}
