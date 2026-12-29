import { mapInOrder } from "../grants/in-order";
import type { RenewalReadDeps } from "./handler";
import { renewalCandidates } from "./handler";
import { paymentFailedRenewal } from "./policy";
import type { RenewalRecipient } from "./recipient";

export type RenewalDryRow = {
  subscriptionSuffix: string;
  ownerUserId: string | null;
  cbUserId: string | null;
  /** `payment-failed`: Rails would write to this one, we don't. */
  status: "would-send" | "payment-failed" | "owner-mismatch" | "owner-unavailable" | "erased";
};
/** Read-only eligibility/recipient probe, never claims or sends. Journal is not inspected:
 * useful before the operator has applied DDL, but not an authorization to enable.
 */
export async function dryRunRenewals(
  deps: RenewalReadDeps,
  day: string,
  suppressed: (recipient: RenewalRecipient, created: number) => Promise<boolean>,
): Promise<RenewalDryRow[]> {
  const rows = await deps.subscriptions(day);
  const listed = { ...deps, subscriptions: async () => rows };
  const candidates = await renewalCandidates(listed, day);
  const paymentFailed = await renewalCandidates(listed, day, paymentFailedRenewal);
  const noNotice = new Set(paymentFailed.map((candidate) => candidate.subscriptionId));
  return mapInOrder(
    [...candidates, ...paymentFailed],
    async (candidate): Promise<RenewalDryRow> => {
      let recipient;
      try {
        recipient = await deps.recipient(candidate.subscriptionId, candidate.customerId);
      } catch {
        return {
          subscriptionSuffix: candidate.subscriptionId.slice(-8),
          ownerUserId: null,
          cbUserId: null,
          status: "owner-unavailable",
        };
      }
      const erased = recipient ? await suppressed(recipient, candidate.created) : false;
      return {
        subscriptionSuffix: candidate.subscriptionId.slice(-8),
        ownerUserId: recipient?.legacyUserId ?? null,
        cbUserId: recipient?.userId ?? null,
        status: !recipient
          ? "owner-mismatch"
          : erased
            ? "erased"
            : noNotice.has(candidate.subscriptionId)
              ? "payment-failed"
              : "would-send",
      };
    },
  );
}
function identity(row: { subscriptionSuffix: string; ownerUserId: string | null }) {
  return JSON.stringify([row.subscriptionSuffix, row.ownerUserId]);
}
export function compareRenewalParity(
  actual: readonly RenewalDryRow[],
  rails: readonly { subscriptionSuffix: string; ownerUserId: string | null }[],
) {
  const left = new Set(actual.map(identity)),
    right = new Set(rails.map(identity));
  // A suffix is not globally unique: refuse to turn a collision into parity.
  const actualSuffixes = new Set(actual.map((row) => row.subscriptionSuffix));
  const railsSuffixes = new Set(rails.map((row) => row.subscriptionSuffix));
  const collision = actualSuffixes.size !== actual.length || railsSuffixes.size !== rails.length;
  const eligibilityMatches =
    !collision &&
    actualSuffixes.size === railsSuffixes.size &&
    [...actualSuffixes].every((suffix) => railsSuffixes.has(suffix));
  const onlyStripe = [...left].filter((value) => !right.has(value));
  const onlyRails = [...right].filter((value) => !left.has(value));
  return {
    matches: !collision && onlyStripe.length === 0 && onlyRails.length === 0,
    eligibilityMatches,
    collision,
    onlyStripe,
    onlyRails,
  };
}
