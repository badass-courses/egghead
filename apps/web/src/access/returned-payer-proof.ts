import { z } from "zod";
import { hmacSchema } from "./access-bridge-model";

export const railsProofId = z.string().regex(/^[1-9]\d*$/);
export const proofTime = z.iso
  .datetime()
  .refine((value) => new Date(value).toISOString() === value);
const ownerSchema = z.strictObject({
  railsUserId: railsProofId,
  scrubbed: z.boolean(),
  updatedAt: proofTime,
});
const liveSchema = z.strictObject({
  railsUserId: railsProofId,
  identityHmac: hmacSchema,
  createdAt: proofTime,
  scrubbed: z.boolean(),
  banned: z.boolean(),
});
export const returnedSubjectSchema = z.strictObject({
  hmac: hmacSchema,
  paid: z.boolean(),
  liveUsers: z.array(liveSchema),
  bindings: z.array(
    z.strictObject({
      optOutId: railsProofId,
      kind: z.enum(["User", "Contact", "unlinked"]),
      ownerUserId: railsProofId.nullable(),
      owner: ownerSchema.nullable(),
    }),
  ),
  oauthOnly: z.boolean(),
});
export const returnedProofSchema = z
  .strictObject({
    format: z.literal("egghead-returned-payer-proof/v1"),
    capturedAt: proofTime,
    challenge: z.string().min(1),
    complete: z.literal(true),
    coverage: z.tuple([
      z.literal("users"),
      z.literal("mailkick_opt_outs"),
      z.literal("contacts"),
      z.literal("oauth"),
    ]),
    subjects: z.array(returnedSubjectSchema),
  })
  .superRefine((proof, context) => {
    const subjectsBySource = new Map<string, string>();
    for (const subject of proof.subjects)
      for (const live of subject.liveUsers) {
        const previous = subjectsBySource.get(live.railsUserId);
        if (previous !== undefined && previous !== subject.hmac)
          context.addIssue({
            code: "custom",
            message: "Returned source bound to multiple subjects",
          });
        subjectsBySource.set(live.railsUserId, subject.hmac);
      }
  });
export type ReturnedSubject = z.infer<typeof returnedSubjectSchema>;
export type ReturnedProof = z.infer<typeof returnedProofSchema>;
export type ReturnedClassification =
  | {
      kind: "proven_return";
      reason: "linked_scrubbed_owner_then_new_account";
      erasedUserId: string;
      returnedUserId: string;
      erasureUpperBound: string;
      returnedCreatedAt: string;
    }
  | { kind: "contact_collision"; reason: "contact_owner_is_live" }
  | { kind: "oauth_only"; reason: "oauth_is_not_return_proof" }
  | {
      kind: "unproven";
      reason:
        | "missing_owner_link"
        | "unresolved_owner"
        | "direct_live_owner"
        | "no_live_account"
        | "not_strictly_after_erasure"
        | "banned_account"
        | "identity_mismatch";
    }
  | {
      kind: "ambiguous";
      reason:
        | "multiple_live_accounts"
        | "conflicting_owners"
        | "owner_binding_mismatch"
        | "conflicting_owner_clock"
        | "duplicate_binding";
    };

export function classifyReturnedSubject(subject: ReturnedSubject): ReturnedClassification {
  if (subject.bindings.length === 0)
    return subject.oauthOnly
      ? { kind: "oauth_only", reason: "oauth_is_not_return_proof" }
      : { kind: "unproven", reason: "missing_owner_link" };
  if (new Set(subject.bindings.map((binding) => binding.optOutId)).size !== subject.bindings.length)
    return { kind: "ambiguous", reason: "duplicate_binding" };
  if (subject.bindings.some((binding) => binding.kind === "unlinked"))
    return { kind: "unproven", reason: "missing_owner_link" };
  const owned = subject.bindings.flatMap((binding) =>
    binding.owner ? [{ binding, owner: binding.owner }] : [],
  );
  if (owned.length !== subject.bindings.length)
    return { kind: "unproven", reason: "unresolved_owner" };
  if (owned.some(({ binding, owner }) => binding.ownerUserId !== owner.railsUserId))
    return { kind: "ambiguous", reason: "owner_binding_mismatch" };
  if (new Set(owned.map(({ owner }) => owner.railsUserId)).size !== 1)
    return { kind: "ambiguous", reason: "conflicting_owners" };
  if (new Set(owned.map(({ owner }) => owner.updatedAt)).size !== 1)
    return { kind: "ambiguous", reason: "conflicting_owner_clock" };
  if (owned.some(({ binding, owner }) => binding.kind === "Contact" && !owner.scrubbed))
    return { kind: "contact_collision", reason: "contact_owner_is_live" };
  if (owned.some(({ owner }) => !owner.scrubbed))
    return { kind: "unproven", reason: "direct_live_owner" };
  if (subject.liveUsers.length > 1) return { kind: "ambiguous", reason: "multiple_live_accounts" };
  const live = subject.liveUsers[0];
  const owner = owned[0]?.owner;
  if (!owner || !live || live.scrubbed) return { kind: "unproven", reason: "no_live_account" };
  if (live.banned) return { kind: "unproven", reason: "banned_account" };
  if (live.identityHmac !== subject.hmac) return { kind: "unproven", reason: "identity_mismatch" };
  if (owner.railsUserId === live.railsUserId || live.createdAt <= owner.updatedAt)
    return { kind: "unproven", reason: "not_strictly_after_erasure" };
  return {
    kind: "proven_return",
    reason: "linked_scrubbed_owner_then_new_account",
    erasedUserId: owner.railsUserId,
    returnedUserId: live.railsUserId,
    erasureUpperBound: owner.updatedAt,
    returnedCreatedAt: live.createdAt,
  };
}
