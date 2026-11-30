import { createHmac } from "node:crypto";

export type SuppressionCheck = (email: string) => Promise<boolean>;
export type SuppressionPurpose = "import" | "send";

const isStripChar = (code: number) => code === 0 || code === 32 || (code >= 9 && code <= 13);

/** Ruby String#strip removes ASCII whitespace and NUL, not Unicode whitespace.
 * Downcase each code point: Ruby's default mapping does not use JS's contextual final sigma.
 */
export function normalizeSuppressionEmail(email: string): string {
  let start = 0;
  let end = email.length;
  while (start < end && isStripChar(email.charCodeAt(start))) start++;
  while (end > start && isStripChar(email.charCodeAt(end - 1))) end--;
  return Array.from(email.slice(start, end), (char) => char.toLowerCase()).join("");
}

export function suppressionHmac(email: string, key: string): string {
  if (!key) throw new Error("Erasure suppression key is missing");
  return createHmac("sha256", key).update(normalizeSuppressionEmail(email), "utf8").digest("hex");
}

/** Pure membership predicate. Neither the key nor the email leaves this function. */
export function isSuppressedEmail(
  email: string,
  input: { key: string; hashes: ReadonlySet<string> },
) {
  return input.hashes.has(suppressionHmac(email, input.key));
}

/** Only missing configuration fails open for sends, preserving login links.
 * Lookup failures propagate: an unavailable list must not silently permit a known erasure.
 * Imports fail closed before querying or writing when the key is absent.
 */
export function createSuppressionCheck(input: {
  purpose: SuppressionPurpose;
  key: () => string | undefined;
  contains: (hmac: string) => Promise<boolean>;
  warn?: (message: string) => void;
}): SuppressionCheck {
  return async (email) => {
    const key = input.key();
    if (!key) {
      if (input.purpose === "send") {
        (input.warn ?? console.warn)("erasure_suppression_key_missing: send allowed");
      }
      return input.purpose === "import";
    }
    return input.contains(suppressionHmac(email, key));
  };
}

/** Filter before identity matching or writes; never put addresses into receipts. */
export async function unsuppressedRows<T extends { email: string | null }>(
  rows: readonly T[],
  check: SuppressionCheck,
): Promise<T[]> {
  const decisions = await Promise.all(
    rows.map(async (row) => (row.email ? check(row.email) : true)),
  );
  return rows.filter((_, index) => decisions[index] === false);
}
