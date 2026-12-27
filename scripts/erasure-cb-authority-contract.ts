import { createHash } from "node:crypto";
import { z } from "zod";
import { refuse } from "./erasure-cb-evidence";

export const AUTHORITY_START = "2026-02-04T00:00:00.000Z";
export const AUTHORITY_POLICY = "completed-deletion-start-v5";
/** Queries run on the address of the organization's own region. */
export const AUTHORITY_API_HOST = "us-east-1.aws.edge.axiom.co";
/** Axiom's own maximum, and far more than there are. An answer this long may be cut off. */
export const AUTHORITY_ROW_LIMIT = 50_000;
const iso = z.iso.datetime().refine((value) => new Date(value).toISOString() === value);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
// A transform captures once per parse; z.lazy would cache its first clock forever.
function withAuthorityValidationInstant<T extends z.ZodType>(factory: (now: number) => T) {
  return z.unknown().transform((value, ctx) => {
    const parsed = factory(authorityValidationInstant()).safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) ctx.addIssue({ ...issue });
    return z.NEVER;
  });
}
export function authorityValidationInstant(value = Date.now()): number {
  return z.number().int().nonnegative().max(8.64e15).parse(value);
}
export function authorityQueries(endTime: string, validationNowMs = Date.now()) {
  const end = new Date(z.iso.datetime({ offset: true }).parse(endTime)).toISOString();
  if (
    Date.parse(end) <= Date.parse(AUTHORITY_START) ||
    Date.parse(end) > authorityValidationInstant(validationNowMs)
  )
    refuse("AUTHORITY_RANGE_INVALID");
  const filter = `['egghead-rails']\n| where _time >= datetime(${AUTHORITY_START}) and _time < datetime(${end})\n| where ['unknown.event'] in ("user.deletion_started", "user.deletion_completed")`;
  return {
    apl: `${filter}\n| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']\n| order by _time asc\n| limit ${AUTHORITY_ROW_LIMIT}`,
    countApl: `${filter}\n| summarize row_count = count()`,
  };
}
export const completedDeletionReceiptSchema = z
  .object({
    version: z.literal(2),
    policy: z.literal(AUTHORITY_POLICY),
    dataset: z.literal("egghead-rails"),
    apiHost: z.literal(AUTHORITY_API_HOST),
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
    /** Accounts whose starts name no address. Rails has to say whose they are. */
    withoutAddress: count,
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
/**
 * `erasedAt` and `completedAt` are the deletion that erased the address. The other
 * two cover everything logged for the account: when its first deletion started,
 * and when its last one finished. `account` is the keyed hash of its Rails id.
 */
const axiomRecordSchema = z
  .object({
    hmac: digest,
    account: digest,
    erasedAt: iso,
    completedAt: iso,
    firstStartedAt: iso,
    lastCompletedAt: iso,
    source: z.literal("axiom-completed-deletion-start"),
  })
  .strict();
/**
 * A finished deletion that names no address. `account` is the keyed hash of the
 * Rails id. It dates nobody until Rails shows which address belonged to it.
 */
const withoutAddressSchema = z
  .object({ account: digest, firstStartedAt: iso, firstCompletedAt: iso, lastCompletedAt: iso })
  .strict();
const sortedUnique = (values: string[]) =>
  values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value);
export const axiomAuthorityReceiptSchema = completedDeletionReceiptSchema.extend({
  authoritySha256: digest,
});
export function axiomAuthoritySchemaAt(validationNowMs: number) {
  validationNowMs = authorityValidationInstant(validationNowMs);
  return z
    .object({
      version: z.literal(2),
      approval: z.string().min(1),
      receipt: completedDeletionReceiptSchema,
      records: z.array(axiomRecordSchema),
      withoutAddress: z.array(withoutAddressSchema),
      /**
       * Addresses the log does name, but without one clear date. Rails must not
       * give them a date by account instead.
       */
      heldByAddress: z.array(digest),
    })
    .strict()
    .superRefine((authority, ctx) => {
      const receipt = authority.receipt;
      const queries = authorityQueries(receipt.endTime, validationNowMs);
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
        receipt.rowCount >= AUTHORITY_ROW_LIMIT ||
        receipt.withoutAddress !== authority.withoutAddress.length ||
        !sortedUnique(authority.withoutAddress.map((row) => row.account)) ||
        !sortedUnique(authority.heldByAddress) ||
        authority.records.some(
          (record) =>
            record.firstStartedAt < receipt.startTime ||
            record.erasedAt < record.firstStartedAt ||
            record.completedAt <= record.erasedAt ||
            record.lastCompletedAt < record.completedAt ||
            record.lastCompletedAt >= receipt.endTime ||
            authority.heldByAddress.includes(record.hmac),
        ) ||
        authority.withoutAddress.some(
          (row) =>
            row.firstStartedAt < receipt.startTime ||
            row.firstCompletedAt <= row.firstStartedAt ||
            row.lastCompletedAt < row.firstCompletedAt ||
            row.lastCompletedAt >= receipt.endTime,
        )
      ) {
        ctx.addIssue({ code: "custom", message: "AUTHORITY_COMPLETION_RECEIPT_INVALID" });
      }
    });
}
export const axiomAuthoritySchema = withAuthorityValidationInstant(axiomAuthoritySchemaAt);
export const CUSTODY_AUTHORITY_POLICY = "completed-deletion-or-custody-v5";
export const AUTHORITY_SOURCE_TOLERANCE_MS = 1000;
// Permit small producer/validator clock differences, never evidence from a later run.
export const CUSTODY_EVIDENCE_CLOCK_SKEW_MS = 60_000;
export function custodyLowerBound(evidence: { recordedAt: string }[]): string | undefined {
  if (evidence.length === 0) return undefined;
  const earliest = Math.min(...evidence.map((item) => Date.parse(item.recordedAt)));
  if (!Number.isFinite(earliest)) return undefined;
  return new Date(earliest - CUSTODY_EVIDENCE_CLOCK_SKEW_MS).toISOString();
}
const custodyPayloadSchema = z
  .object({
    hmac: digest,
    source: z.literal("custody-erase-receipt"),
    erasedAt: iso,
    completedAt: iso.nullable(),
    checksCompletedAt: iso,
    completionBasis: z.enum([
      "emitted-completion",
      "run-start-lower-bound",
      "readback-upper-bound",
    ]),
    timeEvidence: z.array(
      z
        .object({
          source: z.enum(["issued-command", "cloudtrail-execute-command"]),
          recordedAt: iso,
          receiptSha256: digest,
        })
        .strict(),
    ),
    postErase: z
      .object({
        email_scrambled: z.literal(true),
        name_clear: z.literal(true),
        cannot_contact: z.literal(true),
        contacts_scrambled: z.literal(true),
        optouts_hashed: z.literal(true),
      })
      .strict(),
    phaseBClean: z.literal(true),
    customerIoClean: z.literal(true),
  })
  .strict();
export function custodyReceiptSha256(payload: unknown): string {
  return createHash("sha256")
    .update(canonicalAuthorityBytes(custodyPayloadSchema.parse(payload)))
    .digest("hex");
}
export function custodyEraseRecordSchemaAt(validationNowMs: number) {
  validationNowMs = authorityValidationInstant(validationNowMs);
  return custodyPayloadSchema.extend({ receiptSha256: digest }).superRefine((record, ctx) => {
    const { receiptSha256, ...payload } = record;
    const lowerBoundEvidence = record.timeEvidence;
    const latestEvidenceTime = record.completedAt ?? record.checksCompletedAt;
    const nowWithSkew = validationNowMs + CUSTODY_EVIDENCE_CLOCK_SKEW_MS;
    for (const item of lowerBoundEvidence) {
      if (Date.parse(item.recordedAt) > nowWithSkew)
        ctx.addIssue({ code: "custom", message: "CUSTODY_EVIDENCE_FUTURE" });
      if (item.recordedAt > latestEvidenceTime)
        ctx.addIssue({ code: "custom", message: "CUSTODY_EVIDENCE_AFTER_COMPLETION" });
    }
    const evidenceInvalid =
      record.completionBasis === "run-start-lower-bound"
        ? !lowerBoundEvidence.some((item) => item.source === "issued-command") ||
          new Set(lowerBoundEvidence.map((item) => item.source)).size !==
            lowerBoundEvidence.length ||
          record.erasedAt !== custodyLowerBound(lowerBoundEvidence)
        : lowerBoundEvidence.length !== 0;
    if (
      evidenceInvalid ||
      (record.completionBasis === "emitted-completion" &&
        (record.completedAt === null || record.erasedAt !== record.completedAt)) ||
      (record.completedAt !== null && record.completedAt < record.erasedAt) ||
      record.checksCompletedAt < (record.completedAt ?? record.erasedAt) ||
      receiptSha256 !== custodyReceiptSha256(payload)
    ) {
      ctx.addIssue({ code: "custom", message: "CUSTODY_ERASE_RECEIPT_INVALID" });
    }
  });
}
export const custodyEraseRecordSchema = withAuthorityValidationInstant(custodyEraseRecordSchemaAt);
export function custodyEraseInputSchemaAt(validationNowMs: number) {
  validationNowMs = authorityValidationInstant(validationNowMs);
  return z
    .object({
      version: z.literal(1),
      records: z.array(custodyEraseRecordSchemaAt(validationNowMs)),
    })
    .strict()
    .superRefine((input, ctx) => {
      if (new Set(input.records.map((record) => record.hmac)).size !== input.records.length)
        ctx.addIssue({ code: "custom", message: "CUSTODY_RECEIPT_DUPLICATE_HMAC" });
    });
}
export const custodyEraseInputSchema = withAuthorityValidationInstant(custodyEraseInputSchemaAt);
export type CustodyEraseRecord = z.infer<typeof custodyEraseRecordSchema>;
export function resolveCustodyAuthority(
  axiom: z.infer<typeof axiomAuthoritySchema>,
  custody: CustodyEraseRecord[],
) {
  const byHmac = new Map(axiom.records.map((record) => [record.hmac, record]));
  const records: (z.infer<typeof axiomRecordSchema> | CustodyEraseRecord)[] = [...axiom.records];
  const held = {
    AUTHORITY_SOURCE_CONFLICT: 0,
    CUSTODY_ERASURE_TIME_UNPROVEN: 0,
    ERASURE_TIME_UNKNOWN: 0,
  };
  for (const record of custody) {
    const previous = byHmac.get(record.hmac);
    const conflict =
      previous &&
      (record.completionBasis === "emitted-completion"
        ? Math.abs(
            Date.parse(previous.completedAt) - Date.parse(record.completedAt ?? record.erasedAt),
          )
        : Date.parse(record.erasedAt) - Date.parse(previous.erasedAt)) >
        AUTHORITY_SOURCE_TOLERANCE_MS;
    if (record.completionBasis === "readback-upper-bound" || conflict) {
      const index = records.findIndex((row) => row.hmac === record.hmac);
      if (index >= 0) records.splice(index, 1);
      if (record.completionBasis === "readback-upper-bound") held.CUSTODY_ERASURE_TIME_UNPROVEN++;
      else held.AUTHORITY_SOURCE_CONFLICT++;
    } else if (!previous) records.push(record);
    else if (record.erasedAt < previous.erasedAt) {
      const index = records.findIndex((row) => row.hmac === record.hmac);
      records.splice(index, 1, record);
    }
    // Agreement never advances the earlier activity boundary.
  }
  records.sort((a, b) => a.hmac.localeCompare(b.hmac));
  const candidates =
    axiom.records.length + Object.values(axiom.receipt.held).reduce((sum, value) => sum + value, 0);
  held.ERASURE_TIME_UNKNOWN =
    candidates -
    records.length -
    held.AUTHORITY_SOURCE_CONFLICT -
    held.CUSTODY_ERASURE_TIME_UNPROVEN;
  return {
    records,
    held,
    authoritySources: {
      axiomCompletedDeletionStart: records.filter(
        (record) => record.source === "axiom-completed-deletion-start",
      ).length,
      custodyEraseReceipt: records.filter((record) => record.source === "custody-erase-receipt")
        .length,
    },
    custodyTimeBases: {
      emittedCompletion: records.filter(
        (record) =>
          record.source === "custody-erase-receipt" &&
          record.completionBasis === "emitted-completion",
      ).length,
      runStartLowerBound: records.filter(
        (record) =>
          record.source === "custody-erase-receipt" &&
          record.completionBasis === "run-start-lower-bound",
      ).length,
    },
  };
}
const mixedReceiptSchema = completedDeletionReceiptSchema.extend({
  version: z.literal(3),
  policy: z.literal(CUSTODY_AUTHORITY_POLICY),
  custodySha256: digest,
  authoritySources: z
    .object({ axiomCompletedDeletionStart: count, custodyEraseReceipt: count })
    .strict(),
  custodyTimeBases: z.object({ emittedCompletion: count, runStartLowerBound: count }).strict(),
  held: z
    .object({
      AUTHORITY_SOURCE_CONFLICT: count,
      CUSTODY_ERASURE_TIME_UNPROVEN: count,
      ERASURE_TIME_UNKNOWN: count,
    })
    .strict(),
});
function mixedAuthoritySchemaAt(validationNowMs: number) {
  validationNowMs = authorityValidationInstant(validationNowMs);
  return z
    .object({
      version: z.literal(3),
      approval: z.string().min(1),
      receipt: mixedReceiptSchema,
      records: z.array(z.union([axiomRecordSchema, custodyEraseRecordSchemaAt(validationNowMs)])),
      sources: z
        .object({
          axiom: axiomAuthoritySchemaAt(validationNowMs),
          custody: custodyEraseInputSchemaAt(validationNowMs),
        })
        .strict(),
    })
    .strict()
    .superRefine((authority, ctx) => {
      const { axiom, custody } = authority.sources;
      if (
        custody.records.some((record) =>
          record.timeEvidence.some((item) => item.recordedAt >= axiom.receipt.endTime),
        )
      )
        ctx.addIssue({ code: "custom", message: "CUSTODY_EVIDENCE_AFTER_QUERY_END" });
      const resolved = resolveCustodyAuthority(axiom, custody.records);
      const expectedReceipt = {
        ...axiom.receipt,
        version: 3,
        policy: CUSTODY_AUTHORITY_POLICY,
        custodySha256: createHash("sha256").update(canonicalAuthorityBytes(custody)).digest("hex"),
        authorityRecords: resolved.records.length,
        authoritySources: resolved.authoritySources,
        custodyTimeBases: resolved.custodyTimeBases,
        held: resolved.held,
      };
      if (
        authority.approval !== axiom.approval ||
        canonicalAuthorityBytes(authority.records) !== canonicalAuthorityBytes(resolved.records) ||
        canonicalAuthorityBytes(authority.receipt) !== canonicalAuthorityBytes(expectedReceipt) ||
        custody.records.some(
          (record) =>
            record.erasedAt < axiom.receipt.startTime ||
            record.checksCompletedAt >= axiom.receipt.endTime,
        ) ||
        new Set(axiom.records.map((record) => record.hmac)).size !== axiom.records.length
      ) {
        ctx.addIssue({ code: "custom", message: "CUSTODY_AUTHORITY_RESOLUTION_INVALID" });
      }
    });
}

export function authoritySchemaAt(validationNowMs: number) {
  return z.union([
    axiomAuthoritySchemaAt(validationNowMs),
    mixedAuthoritySchemaAt(validationNowMs),
  ]);
}
export const authoritySchema = withAuthorityValidationInstant(authoritySchemaAt);
export const authorityReceiptSchema = z.union([
  axiomAuthorityReceiptSchema,
  mixedReceiptSchema.extend({ authoritySha256: digest }),
]);

/** Authority/receipt wire form: recursively sorted ASCII schema keys, two-space
 * JSON indentation, standard JSON separators, UTF-8 without BOM, exactly one LF.
 * Arrays retain order; empty arrays/objects stay []/{}. Schema strings are ASCII.
 * Query descriptor hashing is a separate, unchanged compact fixed-order format.
 */
function sortedAuthorityValue(input: unknown): unknown {
  if (Array.isArray(input)) return input.map((item: unknown) => sortedAuthorityValue(item));
  if (input !== null && typeof input === "object") {
    const object = z.record(z.string(), z.unknown()).parse(input);
    return Object.fromEntries(
      Object.keys(object)
        .toSorted()
        .map((key) => [key, sortedAuthorityValue(object[key])]),
    );
  }
  return input;
}
export function canonicalAuthorityBytes(value: unknown): string {
  return JSON.stringify(sortedAuthorityValue(value), null, 2) + "\n";
}
export function parseAuthorityReceipt(bytes: string) {
  const receipt = authorityReceiptSchema.parse(JSON.parse(bytes));
  if (bytes !== canonicalAuthorityBytes(receipt)) refuse("AUTHORITY_RECEIPT_NONCANONICAL");
  return receipt;
}
export function parseCompletedAuthority(bytes: string, validationNowMs = Date.now()) {
  const value: unknown = JSON.parse(bytes);
  if (z.object({ version: z.literal(1) }).safeParse(value).success)
    refuse("AUTHORITY_V1_START_ONLY_REFUSED");
  const authority = authoritySchemaAt(validationNowMs).parse(value);
  if (bytes !== canonicalAuthorityBytes(authority)) refuse("AUTHORITY_NONCANONICAL");
  return authority;
}
