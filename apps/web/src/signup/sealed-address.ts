/** What a link that brings an old account back carries instead of a secret
 * (old-account.ts). Only the shape: opening it is what proves it. No imports, because the
 * browser reads it too. */
export function parseSealedAddress(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,2000}$/.test(value) ? value : null;
}

/** It stands behind the `#`, which a browser never sends, so our request log can't have it. */
export const sealedAddressIn = (hash: string) =>
  parseSealedAddress(new URLSearchParams(hash.replace(/^#/, "")).get("a"));
