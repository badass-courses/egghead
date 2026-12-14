import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

/** Distinct from the erasure suppression key family by design: linking and
 * erasure must never share a key, so neither table can be joined to the other.
 */
export const LEGACY_IDENTITY_KEY_ENV = "EGGHEAD_LEGACY_IDENTITY_HMAC_KEY";

const KEY_FORMAT = /^[0-9a-f]{64}$/;
const ANY_CASE_HEX_KEY = /^[0-9a-fA-F]{64}$/;

/** Refusal text never includes the key, the email or a digest. */
export class LegacyIdentityKeyRefused extends Error {
  constructor() {
    super(`${LEGACY_IDENTITY_KEY_ENV} is missing, malformed or reuses the suppression key`);
    this.name = "LegacyIdentityKeyRefused";
  }
}

export type LegacyIdentityKey = {
  readonly kind: "legacy-identity-key";
  readonly key: Promise<CryptoKey>;
};

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Every byte string the suppression key could act as. Core uses its raw UTF-8
 * bytes; a hex-shaped value is also treated as its decoded bytes, so neither
 * reading of it may equal the index key.
 */
function suppressionKeyReadings(raw: string | undefined): Uint8Array[] {
  if (!raw) return [];
  const readings = [new TextEncoder().encode(raw)];
  if (ANY_CASE_HEX_KEY.test(raw)) readings.push(hexBytes(raw));
  return readings;
}

/** The key is 32 random bytes written as lowercase hex and decoded before use.
 * Reuse of the suppression key's effective bytes is refused.
 */
export function legacyIdentityKey(
  env: Readonly<Record<string, string | undefined>>,
): LegacyIdentityKey {
  const raw = env[LEGACY_IDENTITY_KEY_ENV];
  if (raw === undefined || !KEY_FORMAT.test(raw)) throw new LegacyIdentityKeyRefused();
  const bytes = hexBytes(raw);
  if (
    suppressionKeyReadings(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]).some((reading) =>
      sameBytes(reading, bytes),
    )
  )
    throw new LegacyIdentityKeyRefused();
  return {
    kind: "legacy-identity-key",
    key: crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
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
  const bytes = await crypto.subtle.sign(
    "HMAC",
    await key.key,
    new TextEncoder().encode(normalized),
  );
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
