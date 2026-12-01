import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";

const singleEmail = z
  .email({ pattern: z.regexes.unicodeEmail })
  .refine((email) => !/[,;<>()"\p{Cc}]/u.test(email));
type ParsedEmail = { success: true; data: string } | { success: false };

/** Preserve Rails' Ruby-compatible HMAC identity before any Auth.js defaults. */
export function parseBetaAuthEmail(value: unknown): ParsedEmail {
  if (typeof value !== "string") return { success: false };
  const parsed = singleEmail.safeParse(normalizeSuppressionEmail(value));
  return parsed.success ? { success: true, data: parsed.data } : { success: false };
}

export function normalizeBetaAuthEmail(value: string): string {
  const parsed = parseBetaAuthEmail(value);
  if (!parsed.success) throw new Error("Invalid email address");
  return parsed.data;
}
