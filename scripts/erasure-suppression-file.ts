import { createHash } from "node:crypto";

/** Accept only hashes, never addresses, headers, SQL output, or extra columns. */
export function parseSuppressionHashes(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.some((line) => !/^[0-9a-f]{64}$/.test(line))) {
    throw new Error("Invalid suppression file: expected lowercase SHA256 HMACs only");
  }
  return [...new Set(lines)].toSorted();
}

export function suppressionFileDigest(hashes: readonly string[]) {
  return createHash("sha256")
    .update(`${hashes.join("\n")}\n`)
    .digest("hex");
}
