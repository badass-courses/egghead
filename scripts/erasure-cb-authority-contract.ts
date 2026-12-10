import { createHash } from "node:crypto";
import { z } from "zod";
import { refuse } from "./erasure-cb-evidence";

export const AUTHORITY_START = "2026-02-04T00:00:00.000Z";
export const AUTHORITY_POLICY = "completed-deletion-start-v2";
const iso = z.iso.datetime().refine((value) => new Date(value).toISOString() === value);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
export function authorityQueries(endTime: string) {
  const end = new Date(z.iso.datetime({ offset: true }).parse(endTime)).toISOString();
  if (Date.parse(end) <= Date.parse(AUTHORITY_START) || Date.parse(end) > Date.now())
    refuse("AUTHORITY_RANGE_INVALID");
  const filter = `['egghead-rails']\n| where _time >= datetime(${AUTHORITY_START}) and _time < datetime(${end})\n| where ['unknown.event'] in ("user.deletion_started", "user.deletion_completed")`;
  return {
    apl: `${filter}\n| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']\n| order by _time asc`,
    countApl: `${filter}\n| summarize row_count = count()`,
  };
}
export const completedDeletionReceiptSchema = z
  .object({
    version: z.literal(2),
    policy: z.literal(AUTHORITY_POLICY),
    dataset: z.literal("egghead-rails"),
    apiHost: z.literal("api.axiom.co"),
    apl: z.string(),
    countApl: z.string(),
    startTime: z.literal(AUTHORITY_START),
    endTime: iso,
    querySha256: digest,
    candidateSha256: digest,
    rowCount: count,
    no_email: count,
    matchedEvents: count,
    authorityRecords: count,
    held: z
      .object({
        noCompletedDeletion: count,
        uncompletedLatestStart: count,
        conflictingUserIds: count,
        ambiguousStarts: count,
        missingUserId: count,
      })
      .strict(),
  })
  .strict();
export const authorityReceiptSchema = completedDeletionReceiptSchema.extend({
  authoritySha256: digest,
});
export const authoritySchema = z
  .object({
    version: z.literal(2),
    approval: z.string().min(1),
    receipt: completedDeletionReceiptSchema,
    records: z.array(
      z
        .object({
          hmac: digest,
          erasedAt: iso,
          completedAt: iso,
          source: z.literal("axiom-completed-deletion-start"),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((authority, ctx) => {
    const receipt = authority.receipt;
    const queries = authorityQueries(receipt.endTime);
    const querySha = createHash("sha256")
      .update(
        JSON.stringify({
          dataset: receipt.dataset,
          apiHost: receipt.apiHost,
          ...queries,
          startTime: receipt.startTime,
          endTime: receipt.endTime,
        }),
      )
      .digest("hex");
    if (
      receipt.apl !== queries.apl ||
      receipt.countApl !== queries.countApl ||
      receipt.querySha256 !== querySha ||
      authority.approval !== `axiom-query:${querySha}` ||
      receipt.authorityRecords !== authority.records.length ||
      receipt.matchedEvents > receipt.rowCount ||
      receipt.authorityRecords > receipt.matchedEvents ||
      authority.records.some(
        (record) =>
          record.erasedAt < receipt.startTime ||
          record.completedAt <= record.erasedAt ||
          record.completedAt >= receipt.endTime,
      )
    ) {
      ctx.addIssue({ code: "custom", message: "AUTHORITY_COMPLETION_RECEIPT_INVALID" });
    }
  });
export function parseCompletedAuthority(bytes: string) {
  const value: unknown = JSON.parse(bytes);
  if (z.object({ version: z.literal(1) }).safeParse(value).success)
    refuse("AUTHORITY_V1_START_ONLY_REFUSED");
  return authoritySchema.parse(value);
}
