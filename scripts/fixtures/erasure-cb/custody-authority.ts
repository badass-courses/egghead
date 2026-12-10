import {
  canonicalAuthorityBytes,
  custodyEraseRecordSchema,
  custodyReceiptSha256,
  type CustodyEraseRecord,
} from "../../erasure-cb-authority-contract";

export function fixtureCustodyRecord(
  hmac: string,
  overrides: Partial<Omit<CustodyEraseRecord, "receiptSha256" | "hmac" | "source">> = {},
): CustodyEraseRecord {
  const payload = {
    hmac,
    source: "custody-erase-receipt",
    erasedAt: "2026-02-06T01:00:00.000Z",
    completedAt: "2026-02-06T01:00:00.000Z",
    checksCompletedAt: "2026-02-06T03:00:00.000Z",
    completionBasis: "emitted-completion",
    timeEvidence: [],
    postErase: {
      email_scrambled: true,
      name_clear: true,
      cannot_contact: true,
      contacts_scrambled: true,
      optouts_hashed: true,
    },
    phaseBClean: true,
    customerIoClean: true,
    ...overrides,
  };
  return custodyEraseRecordSchema.parse({
    ...payload,
    receiptSha256: custodyReceiptSha256(payload),
  });
}
export function fixtureCustodyBytes(records: CustodyEraseRecord[]) {
  return canonicalAuthorityBytes({ version: 1, records });
}
