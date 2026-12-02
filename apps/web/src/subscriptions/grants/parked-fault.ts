import type { ErasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
import { z } from "zod";

const reference = z
  .union([z.string().regex(/^[a-f0-9]{24}$/), z.literal("unavailable")])
  .nullable();
const known = z.object({
  event: z.literal("support_fault"),
  name: z.literal("erasure_parked_paid_order"),
  code: z.literal("erasure_parked_paid_order"),
  reason: z.enum(["erasure_sentinel_user", "config_missing_key"]),
  customerRef: reference,
  retryable: z.literal(false),
});
const unknown = z.object({
  event: z.literal("support_fault"),
  name: z.literal("receipt_shape_unknown"),
  code: z.literal("receipt_shape_unknown"),
  reason: z.literal("receipt_shape_unknown"),
  customerRef: reference,
  retryable: z.literal(false),
});
export type GrantParkedFault =
  | ErasureSentinelSupportFault
  | z.infer<typeof known>
  | z.infer<typeof unknown>;
export function unknownParkedReceipt(): z.infer<typeof unknown> {
  return {
    event: "support_fault",
    name: "receipt_shape_unknown",
    code: "receipt_shape_unknown",
    reason: "receipt_shape_unknown",
    customerRef: "unavailable",
    retryable: false,
  };
}
/** Persisted JSON is an untrusted/versioned boundary. Never echo bad contents. */
export function readParkedFault(raw: unknown, indexed = false): GrantParkedFault | undefined {
  try {
    const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (value == null) return indexed ? unknownParkedReceipt() : undefined;
    const parsed = z.union([known, unknown]).safeParse(value);
    return parsed.success ? parsed.data : unknownParkedReceipt();
  } catch {
    return unknownParkedReceipt();
  }
}
