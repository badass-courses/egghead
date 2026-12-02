export type SuppressionCheck = (email: string) => Promise<boolean>;
/** `send` is only the requested sign-in-link boundary, never marketing consent. */
export type SuppressionPurpose = "import" | "send" | "marketing" | "identity";

/** Startup alarm, not an outage switch. Never include key, recipient or digest. */
export function alarmMissingSuppressionKey(input: {
  runtime: "local" | "beta" | "production";
  key: string | undefined;
  alarm?: (message: string) => void;
}) {
  if (input.runtime !== "local" && !input.key) {
    (input.alarm ?? console.error)("erasure_suppression_key_missing: startup_alarm count=1");
  }
}

/** Terminal workflow outcome: never turn absent suppression proof into retries
 * or user creation. Requested existing-user email is a different capability. */
export function refuseUnconfiguredUserCreation(key: string | undefined, log = console.warn) {
  if (key) return null;
  log("erasure_suppression: missing_key_user_creation_workflow_skipped count=1");
  return { status: "skipped", reason: "erasure_key_missing" } as const;
}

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

function importHmacKey(key: string): Promise<CryptoKey> {
  if (!key) throw new Error("Erasure suppression key is missing");
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function digestEmail(email: string, key: Promise<CryptoKey>): Promise<string> {
  const normalized = normalizeSuppressionEmail(email);
  if (!normalized) throw new Error("Erasure suppression identity missing");
  const bytes = await crypto.subtle.sign("HMAC", await key, new TextEncoder().encode(normalized));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Web Crypto works in both Node and Edge routes. No Node-only module may be
 * imported here: the builder DB adapter is also used by Edge OpenGraph routes.
 */
export async function suppressionHmac(email: string, key: string): Promise<string> {
  return digestEmail(email, importHmacKey(key));
}

/** Pure membership predicate. Neither the key nor the email leaves this function. */
export async function isSuppressedEmail(
  email: string,
  input: { key: string; hashes: ReadonlySet<string> },
) {
  return input.hashes.has(await suppressionHmac(email, input.key));
}

/** Only requested sign-in links retain the missing-key compatibility policy.
 * Marketing/lifecycle/invitation/identify operations, identity operations and imports fail closed.
 * Each missing-key refusal logs one address-free count event. Lookup failures
 * propagate: an unavailable list never supplies permission.
 */
export function createSuppressionCheck(input: {
  purpose: SuppressionPurpose;
  key: () => string | undefined;
  contains: (hmac: string) => Promise<boolean>;
  warn?: (message: string) => void;
}): SuppressionCheck {
  // Import the key once per checker/configuration, not once per Rails row.
  let cachedKey: { raw: string; imported: Promise<CryptoKey> } | undefined;
  return async (email) => {
    // Missing identity is never evidence of permission, even when a caller
    // bypasses the shared import guard. Do not hash the empty normalized value.
    if (!normalizeSuppressionEmail(email)) return true;
    const key = input.key();
    if (!key) {
      if (input.purpose === "send") {
        (input.warn ?? console.warn)("erasure_suppression_key_missing: send allowed");
      }
      if (input.purpose === "marketing") {
        (input.warn ?? console.warn)(
          "erasure_suppression_key_missing: non_transactional_refused count=1",
        );
      }
      return input.purpose !== "send";
    }
    if (cachedKey?.raw !== key) cachedKey = { raw: key, imported: importHmacKey(key) };
    return input.contains(await digestEmail(email, cachedKey.imported));
  };
}

/** Check every side of a source/target identity match before granting anything.
 * A missing address or source digest is unproved identity, never permission.
 * Hash evidence is computed at the source with the same Rails key.
 */
export async function isImportIdentitySuppressed(input: {
  identities: readonly (
    | { email: string | null }
    | { hmac: string | null; contains: (hmac: string) => Promise<boolean> }
  )[];
  check: SuppressionCheck;
}): Promise<boolean> {
  const decisions = await Promise.all(
    input.identities.map(async (identity) => {
      if ("email" in identity) {
        return identity.email !== null && normalizeSuppressionEmail(identity.email).length > 0
          ? input.check(identity.email)
          : true;
      }
      return identity.hmac ? identity.contains(identity.hmac) : true;
    }),
  );
  return decisions.some(Boolean);
}

/** Filter before identity matching or writes; never put addresses into receipts. */
export async function unsuppressedRows<T extends { email: string | null }>(
  rows: readonly T[],
  check: SuppressionCheck,
): Promise<T[]> {
  const decisions = await Promise.all(
    rows.map((row) => isImportIdentitySuppressed({ identities: [{ email: row.email }], check })),
  );
  return rows.filter((_, index) => decisions[index] === false);
}
