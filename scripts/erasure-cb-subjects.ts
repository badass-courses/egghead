import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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
    // The strict schema permits only a flat object and an array of strings.
    // Inspect original JSON string tokens so escaped duplicate keys cannot be
    // hidden by JSON.parse's last-member-wins behavior.
    const keys = new Set<string>();
    for (const token of bytes.matchAll(/"(?:\\.|[^"\\])*"/g)) {
      if (!/^\s*:/.test(bytes.slice(token.index + token[0].length))) continue;
      const name = z.string().parse(JSON.parse(token[0]));
      if (keys.has(name)) return refuse("SUBJECT_FILE_INVALID");
      keys.add(name);
    }
    return new Set(file.hmacs.toSorted());
  } catch {
    return refuse("SUBJECT_FILE_INVALID");
  }
}

export async function readPinnedSubjects(path: string | undefined, expected: string | undefined) {
  if (!path || !expected) refuse("SUBJECT_FILE_PIN_REQUIRED");
  const bytes = await readFile(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expected) refuse("SUBJECT_FILE_PIN_REQUIRED");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return refuse("SUBJECT_FILE_INVALID");
  }
  return { subjects: parseSubjects(text), sha256 };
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
