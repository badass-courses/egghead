import { z } from "zod";
import {
  bridgeHash,
  canonicalBridge,
  hmacSchema,
} from "../apps/web/src/access/access-bridge-model";
import { proofTime } from "../apps/web/src/access/returned-payer-proof";
import { axiomAuthoritySchema, canonicalAuthorityBytes } from "./erasure-cb-authority-contract";

/** A custody receipt is a custodian-issued artifact, not a timestamp supplied
 * on the command line. Its original bytes and resulting scope both need review.
 * This parser is not a signature verifier or a live desk-approval lookup.
 */
export const custodyEraseReceiptSchema = z.strictObject({
  format: z.literal("egghead-custody-erasure-receipt/v1"),
  approvalRef: z.string().min(1),
  confirmed: z.literal(true),
  confirmedAt: proofTime,
  target: hmacSchema.optional(),
  hmacs: z.array(hmacSchema).min(1),
});
const rearmPlanSchema = z.strictObject({
  format: z.literal("egghead-confirmed-erasure-plan/v1"),
  target: hmacSchema,
  authoritySha256: hmacSchema,
  ops: z
    .array(
      z.strictObject({
        hmac: hmacSchema,
        at: proofTime,
        authority: z.enum(["axiom_completed_episode", "custody_erase_receipt"]),
      }),
    )
    .min(1)
    .max(100),
});
export type RearmPlan = z.infer<typeof rearmPlanSchema>;
export function freezeRearmPlan(value: RearmPlan) {
  const plan = rearmPlanSchema.parse(value);
  if (new Set(plan.ops.map((op) => op.hmac)).size !== plan.ops.length)
    throw new Error("Duplicate confirmed erasure scope");
  const text = `${canonicalBridge(plan)}\n`;
  return { plan, text, hash: bridgeHash(text) };
}
export function parseRearmPlan(text: string, hash: string) {
  if (bridgeHash(text) !== hmacSchema.parse(hash)) throw new Error("Rearm plan hash mismatch");
  const frozen = freezeRearmPlan(rearmPlanSchema.parse(JSON.parse(text)));
  if (text !== frozen.text) throw new Error("Rearm plan is not canonical");
  return frozen.plan;
}
export function planConfirmedErasure(input: {
  scope: string[];
  authorityBytes: string;
  authoritySha256: string;
  target: string;
  now: number;
}) {
  if (bridgeHash(input.authorityBytes) !== hmacSchema.parse(input.authoritySha256))
    throw new Error("Erasure authority hash mismatch");
  const scope = z.array(hmacSchema).min(1).max(100).parse(input.scope).toSorted();
  if (new Set(scope).size !== scope.length) throw new Error("Duplicate approved erasure identity");
  const raw: unknown = JSON.parse(input.authorityBytes);
  const custody = custodyEraseReceiptSchema.safeParse(raw);
  let events: { hmac: string; at: string; authority: RearmPlan["ops"][number]["authority"] }[];
  if (custody.success) {
    if (
      input.authorityBytes !== `${canonicalBridge(custody.data)}\n` ||
      (custody.data.target !== undefined && custody.data.target !== input.target) ||
      new Set(custody.data.hmacs).size !== custody.data.hmacs.length
    )
      throw new Error("Custody receipt target or bytes mismatch");
    events = custody.data.hmacs.map((hmac) => ({
      hmac,
      at: custody.data.confirmedAt,
      authority: "custody_erase_receipt",
    }));
  } else {
    // PR 125's generic parser also admits custody/mixed records, including
    // lower-bound evidence without a completion event. This route is Axiom-only;
    // the separately reviewed custody-receipt adapter above stays independent.
    const authority = axiomAuthoritySchema.parse(raw);
    if (input.authorityBytes !== canonicalAuthorityBytes(authority))
      throw new Error("AUTHORITY_NONCANONICAL");
    events = authority.records.map((row) => ({
      hmac: row.hmac,
      at: row.completedAt,
      authority: "axiom_completed_episode",
    }));
  }
  const ops = scope.map((hmac) => {
    const matches = events.filter((row) => row.hmac === hmac);
    const event = matches[0];
    if (matches.length !== 1 || !event || Date.parse(event.at) > input.now)
      throw new Error("Confirmed erasure event missing, ambiguous or future");
    return event;
  });
  return freezeRearmPlan({
    format: "egghead-confirmed-erasure-plan/v1",
    target: input.target,
    authoritySha256: input.authoritySha256,
    ops,
  });
}
