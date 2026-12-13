import { z } from "zod";

const subjectSchema = z.string().regex(/^[a-f0-9]{16}$/);
export const reviewedBlockerExceptionSchema = z.strictObject({
  subject: subjectSchema,
  code: z.literal("OAUTH_ACCOUNT_CREATION_UNKNOWN"),
  reason: z.literal("direct_request"),
  requestedAt: z.union([
    z.iso.date(),
    z.iso.datetime().refine((value) => !/\.\d{4,}Z$/.test(value)),
  ]),
  reviewer: z.string().trim().min(1),
});
export type ReviewedBlockerException = z.infer<typeof reviewedBlockerExceptionSchema>;

export const creationExceptionsSchema = z
  .strictObject({
    version: z.literal(1),
    approval: z.string().trim().min(1),
    subjects: z.array(subjectSchema),
    entries: z.array(reviewedBlockerExceptionSchema).default([]),
  })
  .refine(
    (value) => new Set(value.entries.map((entry) => entry.subject)).size === value.entries.length,
    {
      message: "duplicate reviewed blocker exception",
    },
  );

/** Only discovered, selected subjects with known erasure authority can qualify. */
export function reviewedExceptionFailure(input: {
  entries: readonly ReviewedBlockerException[];
  erasures: ReadonlyMap<string, number | null>;
  asOf: number;
}): string | null {
  for (const entry of input.entries) {
    if (!input.erasures.has(entry.subject)) return "EXCEPTION_SUBJECT_NOT_DISCOVERED";
    const erasedAt = input.erasures.get(entry.subject);
    if (erasedAt === undefined || erasedAt === null) return "EXCEPTION_ERASURE_TIME_REQUIRED";
    // Date-only is midnight UTC. Do not round either timestamp to the day.
    const requestedAt = Date.parse(entry.requestedAt);
    if (!Number.isFinite(requestedAt) || requestedAt > input.asOf)
      return "EXCEPTION_REQUEST_DATE_INVALID";
    if (requestedAt <= erasedAt) return "EXCEPTION_REQUEST_BEFORE_ERASURE";
  }
  return null;
}

export function reviewedUnknownAccount(input: {
  entries: readonly ReviewedBlockerException[];
  subject: string;
  erasedAt: number | null;
  asOf: number;
}): boolean {
  const erasedAt = input.erasedAt;
  return (
    erasedAt !== null &&
    input.entries.some(
      (entry) =>
        entry.subject === input.subject &&
        entry.code === "OAUTH_ACCOUNT_CREATION_UNKNOWN" &&
        entry.reason === "direct_request" &&
        Date.parse(entry.requestedAt) > erasedAt &&
        Date.parse(entry.requestedAt) <= input.asOf,
    )
  );
}
