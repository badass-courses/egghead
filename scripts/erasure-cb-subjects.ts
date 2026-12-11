import { z } from "zod";
import { refuse } from "./erasure-cb-evidence";
import type { Match } from "./erasure-cb-model";

const subjectFileSchema = z
  .object({
    version: z.literal(1),
    hmacs: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
  })
  .strict();

// Pin the original bytes; normalize only the candidate-set projection.
export function parseSubjects(bytes: string): ReadonlySet<string> {
  try {
    const file = subjectFileSchema.parse(JSON.parse(bytes));
    return new Set(file.hmacs.toSorted());
  } catch {
    return refuse("SUBJECT_FILE_INVALID");
  }
}

export function selectSubjects(matches: Map<string, Match>, subjects: ReadonlySet<string> | null) {
  if (subjects === null) return matches;
  const discovered = new Set([...matches.values()].map((match) => match.hmac));
  for (const hmac of subjects) if (!discovered.has(hmac)) refuse("SUBJECT_NOT_CANDIDATE");
  // Keep all identities for each requested HMAC, never just the first login.
  return new Map([...matches].filter(([, match]) => subjects.has(match.hmac)));
}

export function assertSubjectPin(input: {
  actual: string | undefined;
  receipt: string | undefined;
  sealed: string | undefined;
}) {
  if (input.receipt !== input.actual || input.sealed !== input.actual)
    refuse("SUBJECT_SHA_MISMATCH");
}
