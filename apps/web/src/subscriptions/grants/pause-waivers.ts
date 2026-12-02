import { createHash } from "node:crypto";
import { z } from "zod";

// Exact reviewed pause-reconciliation manifest. This pins identities AND their
// one-period caps, not a date window or a general permission to accept voids.
// Keep customer-specific manifest data private; only its digest belongs here.
export const APPROVED_PAUSE_WAIVERS_SHA256 =
  "6d34976d1df00ae14677f286c21482d234d298b292782d591012b7decd710422";
export const APPROVED_PAUSE_WAIVER_COUNT = 47;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z
  .object({
    version: z.literal(1),
    waivers: z
      .array(
        z
          .object({
            invoiceSha256: digest,
            subscriptionSha256: digest,
            periodEnd: z.number().int().positive().max(2147483647),
          })
          .strict(),
      )
      .length(APPROVED_PAUSE_WAIVER_COUNT),
  })
  .strict();
export type PauseWaiverManifest = z.infer<typeof manifestSchema>;
export interface PauseWaiverPolicy {
  manifestSha256: string;
  hasSubscription(id: string): boolean;
  allows(input: {
    invoiceId: string;
    subscriptionId: string;
    subscriptionStatus: string;
    invoiceStatus: string | null;
    periodEnd: number;
    invoiceLinePeriodEnd: number;
  }): boolean;
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function canonicalPauseWaivers(manifest: PauseWaiverManifest) {
  return JSON.stringify({
    version: manifest.version,
    waivers: manifest.waivers
      .toSorted((a, b) => a.invoiceSha256.localeCompare(b.invoiceSha256))
      .map(({ invoiceSha256, subscriptionSha256, periodEnd }) => ({
        invoiceSha256,
        subscriptionSha256,
        periodEnd,
      })),
  });
}

/** Pure evidence policy; the shared paid-through rule still decides access.
 * Production callers must obtain this through requireApprovedPauseWaivers.
 */
export function createPauseWaiverPolicy(manifest: PauseWaiverManifest): PauseWaiverPolicy {
  const entries = new Map(manifest.waivers.map((entry) => [entry.invoiceSha256, entry]));
  return {
    manifestSha256: sha256(canonicalPauseWaivers(manifest)),
    hasSubscription: (id) =>
      manifest.waivers.some((entry) => entry.subscriptionSha256 === sha256(id)),
    allows: (input) => {
      if (input.subscriptionStatus !== "active" || input.invoiceStatus !== "void") return false;
      const waiver = entries.get(sha256(input.invoiceId));
      return (
        waiver !== undefined &&
        waiver.subscriptionSha256 === sha256(input.subscriptionId) &&
        Number.isSafeInteger(input.periodEnd) &&
        input.periodEnd > 0 &&
        input.periodEnd <= waiver.periodEnd &&
        input.periodEnd <= input.invoiceLinePeriodEnd
      );
    },
  };
}

/** Required production config, never an empty/default allowlist on failure. */
export function requireApprovedPauseWaivers(raw: string | undefined): PauseWaiverPolicy {
  if (!raw) throw new Error("Grant pause waiver manifest missing");
  const input: unknown = JSON.parse(raw);
  const manifest = manifestSchema.parse(input);
  if (
    new Set(manifest.waivers.map((row) => row.invoiceSha256)).size !==
      APPROVED_PAUSE_WAIVER_COUNT ||
    new Set(manifest.waivers.map((row) => row.subscriptionSha256)).size !==
      APPROVED_PAUSE_WAIVER_COUNT ||
    sha256(canonicalPauseWaivers(manifest)) !== APPROVED_PAUSE_WAIVERS_SHA256
  )
    throw new Error("Grant pause waiver manifest not approved");
  return createPauseWaiverPolicy(manifest);
}
