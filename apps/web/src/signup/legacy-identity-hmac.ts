import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

/** Distinct from the erasure suppression key family by design: linking and
 * erasure must never share a key, so neither table can be joined to the other.
 */
export const LEGACY_IDENTITY_KEY_ENV = "EGGHEAD_LEGACY_IDENTITY_HMAC_KEY";

/** Both names the suppression key is read under (core and Node tools use the
 * prefixed one; Rails and the custody tools also read the unprefixed one).
 */
const SUPPRESSION_KEY_ENVS = [
  "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY",
  "ERASURE_SUPPRESSION_HMAC_KEY",
] as const;

const KEY_FORMAT = /^[0-9a-f]{64}$/;
const ANY_CASE_HEX_KEY = /^[0-9a-fA-F]{64}$/;
/** HMAC-SHA256 block size. */
const BLOCK_BYTES = 64;

/** Refusal text never includes the key, the email or a digest. */
export class LegacyIdentityKeyRefused extends Error {
  constructor() {
    super(`${LEGACY_IDENTITY_KEY_ENV} is missing, malformed or reuses the suppression key`);
    this.name = "LegacyIdentityKeyRefused";
  }
}

export type LegacyIdentityKey = {
  readonly kind: "legacy-identity-key";
  readonly key: CryptoKey;
};

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

/**
 * The key HMAC-SHA256 actually uses (RFC 2104): a key longer than the 64-byte
 * block is first replaced by its SHA-256, then the key is zero-padded to the
 * block. Two byte strings with the same effective key produce identical HMACs,
 * so reuse is compared here, never on env strings.
 */
async function effectiveHmacKey(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const short =
    bytes.length > BLOCK_BYTES
      ? new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
      : bytes;
  const block = new Uint8Array(BLOCK_BYTES);
  block.set(short);
  return block;
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * Every byte string a configured suppression key could act as. Core
 * (`importHmacKey`) and Rails (`OpenSSL::HMAC`) use the value's exact UTF-8
 * bytes, untrimmed and unvalidated; a 64-hex value is also read as its decoded
 * bytes, so neither reading may share an effective key with the index key.
 */
function suppressionKeyReadings(env: Readonly<Record<string, string | undefined>>) {
  return SUPPRESSION_KEY_ENVS.flatMap((name) => {
    const raw = env[name];
    if (!raw) return [];
    const readings = [new TextEncoder().encode(raw)];
    if (ANY_CASE_HEX_KEY.test(raw)) readings.push(hexBytes(raw));
    return readings;
  });
}

/** The key is 32 random bytes written as lowercase hex and decoded before use.
 * Refused when missing, malformed, or when its effective HMAC key equals the
 * suppression key's under any reading.
 */
export async function legacyIdentityKey(
  env: Readonly<Record<string, string | undefined>>,
): Promise<LegacyIdentityKey> {
  const raw = env[LEGACY_IDENTITY_KEY_ENV];
  if (raw === undefined || !KEY_FORMAT.test(raw)) throw new LegacyIdentityKeyRefused();
  const bytes = hexBytes(raw);
  const effective = await effectiveHmacKey(bytes);
  const reused = await Promise.all(
    suppressionKeyReadings(env).map(async (reading) =>
      sameBytes(await effectiveHmacKey(reading), effective),
    ),
  );
  if (reused.some(Boolean)) throw new LegacyIdentityKeyRefused();
  return {
    kind: "legacy-identity-key",
    key: await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]),
  };
}

/** Exactly the erasure-suppression normaliser (Ruby String#strip + downcase),
 * so a person matched by suppression is the same person matched here.
 */
export const normalizeLegacyIdentityEmail = normalizeSuppressionEmail;

/** Web Crypto only: usable from Node scripts and Edge routes alike. */
export async function legacyIdentityHmac(email: string, key: LegacyIdentityKey): Promise<string> {
  const normalized = normalizeLegacyIdentityEmail(email);
  if (!normalized) throw new Error("Legacy identity email missing");
  return hmacHex(key, normalized);
}

async function hmacHex(key: LegacyIdentityKey, text: string) {
  const bytes = await crypto.subtle.sign("HMAC", key.key, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Label for erased-Rails-id markers. It has no "@", so a marker digest can
 * never equal an email digest; the id follows the colon in decimal.
 */
export const LEGACY_IDENTITY_ERASURE_LABEL = "egghead-legacy-identity-erasure:rails-user-id:";

/**
 * Erasure marker for one Rails user id: HMAC-SHA256 under the index key of the
 * fixed label plus the decimal id. Never the raw id. The CB erasure pass writes
 * one per erased Rails id; every loader batch withholds rows whose id matches.
 */
export function legacyRailsIdMarker(railsUserId: string, key: LegacyIdentityKey): Promise<string> {
  if (!/^[1-9][0-9]{0,19}$/.test(railsUserId)) throw new Error("invalid Rails user id");
  return hmacHex(key, LEGACY_IDENTITY_ERASURE_LABEL + railsUserId);
}

/** Fixed fingerprint label. It has no "@", so it is never a normalised email
 * and its digest can never equal a row digest.
 */
export const LEGACY_IDENTITY_KEY_FINGERPRINT_LABEL = "egghead-legacy-identity-index:v1";

/**
 * Non-reversible fingerprint of the index key: HMAC-SHA256 of a fixed label
 * under that key, lowercase hex. Every run row stores its loader's; the router
 * and any resuming loader compare their own, so an index loaded under one key
 * is never read or extended under another.
 */
export function legacyIdentityKeyFingerprint(key: LegacyIdentityKey): Promise<string> {
  return hmacHex(key, LEGACY_IDENTITY_KEY_FINGERPRINT_LABEL);
}

/** Fixed label for the suppression key's fingerprint: no "@", so it is never a
 * normalised email and can never equal a tombstone digest.
 */
export const SUPPRESSION_KEY_FINGERPRINT_LABEL = "egghead-erasure-suppression:key-fingerprint:v1";

/**
 * Non-reversible fingerprint of the erasure SUPPRESSION key, read as UTF-8
 * bytes exactly as `suppressionHmac` reads it. The CB erasure pass, whose key
 * is proven by opening Rails evidence sealed under it, records this under the
 * loader lock; every loader batch must present the same one, so a loader with a
 * wrong but non-empty key refuses instead of silently missing every tombstone.
 */
export async function suppressionKeyFingerprint(suppressionKey: string): Promise<string> {
  if (!suppressionKey) throw new Error("Erasure suppression key is missing");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(suppressionKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(SUPPRESSION_KEY_FINGERPRINT_LABEL),
  );
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
