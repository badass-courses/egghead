import {
  ErasureSentinelRefusal,
  erasureSentinelSupportFault,
  isErasureSentinelUser,
  type ErasureSentinelIdentity,
} from "@egghead/core/erasure-sentinel";

/** Refuse before checkout/provider mutation. The caller supplies a customer only
 * if already resolved; a null opaque reference means no customer existed yet.
 */
export async function assertCheckoutNotErasureSentinel(
  identity: ErasureSentinelIdentity,
  customerId: string | null = null,
) {
  if (!isErasureSentinelUser(identity)) return;
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  const fault =
    customerId && !key
      ? {
          ...(await erasureSentinelSupportFault({ customerId: null, key })),
          customerRef: "unavailable",
        }
      : await erasureSentinelSupportFault({ customerId, key });
  console.error(JSON.stringify(fault));
  throw new ErasureSentinelRefusal();
}
