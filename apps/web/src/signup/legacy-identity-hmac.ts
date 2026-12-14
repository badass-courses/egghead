import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

/** Distinct from the erasure suppression key family by design: linking and
 * erasure must never share a key, so neither table can be joined to the other.
 */
export const LEGACY_IDENTITY_KEY_ENV = "EGGHEAD_LEGACY_IDENTITY_HMAC_KEY";

const KEY_FORMAT = /^[0-9a-f]{64}$/;

/** Refusal text never includes the key, the email or a digest. */
export class LegacyIdentityKeyRefused extends Error {
  constructor() {
    super(`${LEGACY_IDENTITY_KEY_ENV} is missing or malformed (expected 64 lowercase hex)`);
    this.name = "LegacyIdentityKeyRefused";
  }
}

export type LegacyIdentityKey = {
  readonly kind: "legacy-identity-key";
  readonly key: Promise<CryptoKey>;
};

/** The key is 32 random bytes written as hex. It is decoded before use, so a
 * suppression-style raw-string key can never produce matching digests.
 * Reusing the suppression key's exact value is refused outright.
 */
export function legacyIdentityKey(
  env: Readonly<Record<string, string | undefined>>,
): LegacyIdentityKey {
  const raw = env[LEGACY_IDENTITY_KEY_ENV];
  if (raw === undefined || !KEY_FORMAT.test(raw)) throw new LegacyIdentityKeyRefused();
  if (raw === env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]) throw new LegacyIdentityKeyRefused();
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index++)
    bytes[index] = Number.parseInt(raw.slice(index * 2, index * 2 + 2), 16);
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
