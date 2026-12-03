export type SourceRecordCreatedAt = string | Date | null | undefined;
export type SuppressionCheck = (
  email: string,
  sourceCreatedAt?: SourceRecordCreatedAt,
) => Promise<boolean>;

type TombstoneEpoch =
  | { kind: "active" }
  | { kind: "lifted"; atMicros: bigint }
  | { kind: "unproved" };

/** Rails exports and SQL DATETIME strings have a UTC contract. Do not guess
 * another timezone or accept a normalized-invalid date (for example Feb 30).
 * Preserve source microseconds when comparing against a millisecond lift.
 */
function timestampMicros(value: SourceRecordCreatedAt): bigint | null {
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? BigInt(value.getTime()) * BigInt(1000) : null;
  if (typeof value !== "string") return null;
  const match =
    /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  const clock = match?.[1]?.replace(" ", "T");
  if (!clock) return null;
  const ms = Date.parse(`${clock}Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== clock) return null;
  const zone = match?.[3] ?? "Z";
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(4, 6));
    if (hours > 23 || minutes > 59) return null;
    offsetMinutes = (zone.startsWith("-") ? -1 : 1) * (hours * 60 + minutes);
  }
  return (
    BigInt(ms - offsetMinutes * 60_000) * BigInt(1000) + BigInt((match?.[2] ?? "").padEnd(6, "0"))
  );
}

export type ImportEpochCheck = (sourceCreatedAt: SourceRecordCreatedAt) => boolean;

function importEpochBlocks(atMicros: bigint | null, sourceCreatedAt: SourceRecordCreatedAt) {
  const created = timestampMicros(sourceCreatedAt);
  return atMicros === null || created === null || created <= atMicros;
}

/** Compile an immutable cutoff once. True means the original source record
 * is still blocked; a missing/unproved lift or source timestamp never allows it. */
export function compileLiftImportEpoch(liftedAt: SourceRecordCreatedAt): ImportEpochCheck {
  const atMicros = timestampMicros(liftedAt);
  return (sourceCreatedAt) => importEpochBlocks(atMicros, sourceCreatedAt);
}

/** A run-owned, immutable privacy snapshot. Account lifts allow only proved
 * source records CREATED strictly afterwards, never pre-lift history. Missing
 * or malformed timestamps stay blocked. Identity preflight uses active rows
 * only; transactional write guards must still re-read current state.
 */
export function suppressionSnapshotContains(
  rows: readonly { hmac: string; liftedAt: string | Date | null }[],
  purpose: "import" | "identity" = "import",
) {
  const epochs = new Map<string, TombstoneEpoch>();
  for (const row of rows) {
    if (epochs.has(row.hmac)) throw new Error("Duplicate suppression snapshot identity");
    const atMicros = timestampMicros(row.liftedAt);
    epochs.set(
      row.hmac,
      row.liftedAt === null
        ? { kind: "active" }
        : atMicros === null
          ? { kind: "unproved" }
          : { kind: "lifted", atMicros },
    );
  }
  return async (hmac: string, sourceCreatedAt?: SourceRecordCreatedAt): Promise<boolean> => {
    const epoch = epochs.get(hmac);
    if (!epoch) return false;
    if (epoch.kind !== "lifted") return true;
    if (purpose === "identity") return false;
    return importEpochBlocks(epoch.atMicros, sourceCreatedAt);
  };
}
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

/** Paid work waits for configuration; it must never be memoized as a skip.
 * State: waiting_for_key (retryable failure) -> running -> completed | parked.
 * Requested existing-account authentication is a different capability.
 */
export function assertPaidOrderKey(key: string | undefined, alarm = console.error): void {
  if (key) return;
  alarm("erasure_suppression_key_missing: paid_order_retry count=1");
  throw new Error("erasure_paid_order_configuration_missing");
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
/** Run-owned digester: one imported HMAC key, the same Rails normalization. */
export function createSuppressionDigester(key: string) {
  const imported = importHmacKey(key);
  return (email: string) => digestEmail(email, imported);
}

export async function suppressionHmac(email: string, key: string): Promise<string> {
  return digestEmail(email, importHmacKey(key));
}

/** Log correlation uses the same Rails suppression digest, never the address.
 * Missing configuration emits only a label, not a weak/unkeyed substitute. */
export async function emailLogFields(email: string, key?: string) {
  return key && normalizeSuppressionEmail(email)
    ? { email_hmac: await suppressionHmac(email, key) }
    : { email_unkeyed: true as const };
}

/** Explicit log-boundary sanitizer, never a global console hook. Event names
 * stay outside this payload. Errors lose stacks/driver metadata; nested values
 * cannot smuggle addresses through validation errors or deletion receipts. */
export async function redactEmailLog(value: unknown, key?: string, depth = 0): Promise<unknown> {
  if (depth > 6) return "[omitted]";
  if (typeof value === "string") {
    const addresses = [...new Set(value.match(/[^\s<>"'(),;:=/?&]+@[^\s<>"'(),;:=/?&]+/gu) ?? [])];
    const replacements = await Promise.all(
      addresses.map(
        async (email) =>
          [
            email,
            key ? `email_hmac:${await suppressionHmac(email, key)}` : "email_unkeyed",
          ] as const,
      ),
    );
    return replacements
      .reduce((text, [email, replacement]) => text.replaceAll(email, replacement), value)
      .replace(/https?:\/\/[^\s<>"']+/gu, "[redacted_url]");
  }
  if (value instanceof Error)
    return { name: value.name, message: await redactEmailLog(value.message, key, depth + 1) };
  if (Array.isArray(value))
    return Promise.all(value.map((item) => redactEmailLog(item, key, depth + 1)));
  if (value && typeof value === "object")
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([name, item]) => [
          String(await redactEmailLog(name, key, depth + 1)),
          /token|secret|password|authorization|cookie|^(?:text|html|body|url|link|stack)$/iu.test(
            name,
          )
            ? "[redacted]"
            : await redactEmailLog(item, key, depth + 1),
        ]),
      ),
    );
  return value;
}

export function createEmailSafeLogger(
  key: () => string | undefined,
  output: Pick<Console, "error" | "warn" | "debug"> = console,
) {
  const safe =
    (level: "error" | "warn" | "debug") =>
    async (...values: unknown[]) => {
      output[level](...(await Promise.all(values.map((value) => redactEmailLog(value, key())))));
    };
  return { error: safe("error"), warn: safe("warn"), debug: safe("debug") };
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
  /** Only a run-owned batch may retain normalized addresses between checks. */
  digestCache?: "batch";
  key: () => string | undefined;
  contains: (hmac: string, sourceCreatedAt?: SourceRecordCreatedAt) => Promise<boolean>;
  warn?: (message: string) => void;
}): SuppressionCheck {
  // Import the key once per checker/configuration, not once per Rails row.
  let cachedKey: { raw: string; imported: Promise<CryptoKey> } | undefined;
  // Run/batch-owned imports may check many source rows for one learner. Cache
  // only their digest, NEVER a timestamp-dependent permission decision. Live
  // account/mail predicates retain no mailbox cache across requests.
  const importDigests = new Map<string, Promise<string>>();
  return async (email, sourceCreatedAt) => {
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
    if (cachedKey?.raw !== key) {
      cachedKey = { raw: key, imported: importHmacKey(key) };
      importDigests.clear();
    }
    let digest: Promise<string>;
    if (input.purpose === "import" && input.digestCache === "batch") {
      const normalized = normalizeSuppressionEmail(email);
      const existing = importDigests.get(normalized);
      digest = existing ?? digestEmail(email, cachedKey.imported);
      if (!existing) importDigests.set(normalized, digest);
    } else digest = digestEmail(email, cachedKey.imported);
    const hmac = await digest;
    return input.purpose === "import"
      ? input.contains(hmac, sourceCreatedAt)
      : input.contains(hmac);
  };
}

/** Check every side of a source/target identity match before granting anything.
 * A missing address or source digest is unproved identity, never permission.
 * Hash evidence is computed at the source with the same Rails key.
 */
export async function isImportIdentitySuppressed(input: {
  identities: readonly (
    | { email: string | null }
    | {
        hmac: string | null;
        contains: (hmac: string, sourceCreatedAt?: SourceRecordCreatedAt) => Promise<boolean>;
      }
  )[];
  sourceCreatedAt?: SourceRecordCreatedAt;
  check: SuppressionCheck;
}): Promise<boolean> {
  const decisions = await Promise.all(
    input.identities.map(async (identity) => {
      if ("email" in identity) {
        return identity.email !== null && normalizeSuppressionEmail(identity.email).length > 0
          ? input.sourceCreatedAt === undefined
            ? input.check(identity.email)
            : input.check(identity.email, input.sourceCreatedAt)
          : true;
      }
      return identity.hmac
        ? input.sourceCreatedAt === undefined
          ? identity.contains(identity.hmac)
          : identity.contains(identity.hmac, input.sourceCreatedAt)
        : true;
    }),
  );
  return decisions.some(Boolean);
}

/** Filter before identity matching or writes; never put addresses into receipts. */
export async function unsuppressedRows<T extends { email: string | null }>(
  rows: readonly T[],
  check: SuppressionCheck,
  sourceCreatedAtFor?: (row: T) => SourceRecordCreatedAt,
): Promise<T[]> {
  const decisions = await Promise.all(
    rows.map((row) =>
      isImportIdentitySuppressed({
        identities: [{ email: row.email }],
        check,
        sourceCreatedAt: sourceCreatedAtFor?.(row),
      }),
    ),
  );
  return rows.filter((_, index) => decisions[index] === false);
}
