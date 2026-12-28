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
  /** Whether the stored address is exactly its trimmed, lowercase form. The
   * hash can't tell: it is taken over that form. */
  plainAddress: z.boolean(),
  /** Rails `current_sign_in_at`. It moves on any signed-in request, and when
   * staff view the site as this person. It shows the account is in use, not
   * that its owner signed in. */
  lastActiveAt: proofTime.nullable(),
  /** When this account asked to move to this address in requests that were
   * never finished. Rails deletes a finished one, and only makes one while no
   * account holds the address. */
  addressRequestedAt: z.array(proofTime),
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
      createdAt: proofTime.nullable(),
      /** Whose replacement address the opt-out has: the one Rails writes when it
       * deletes this owner (`own`), or one it writes for somebody else (`other`).
       * `none` means it has no replacement address: it still has the address
       * someone unsubscribed, or it has a hash and no address at all. */
      replacement: z.enum(["none", "own", "other"]),
    }),
  ),
  oauthOnly: z.boolean(),
});
export const returnedProofSchema = z
  .strictObject({
    // v2 added account activity and the times that date an address move. A v1
    // file can't show either, so it is refused.
    format: z.literal("egghead-returned-payer-proof/v2"),
    capturedAt: proofTime,
    challenge: z.string().min(1),
    complete: z.literal(true),
    coverage: z.tuple([
      z.literal("users"),
      z.literal("mailkick_opt_outs"),
      z.literal("contacts"),
      z.literal("oauth"),
      z.literal("email_change_requests"),
    ]),
    /** Opt-outs whose address was replaced and that have no hash. Nobody can say
     * whose address those were, so the proof can only count them. */
    optOutsWithoutHash: z.number().int().nonnegative(),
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
/** What shows that the address moved to the kept account after the deletion. */
export type MoveProof = "deletion_opt_out" | "leftover_change_request";
/** Why only a person can settle a kept account. */
export const readingReasonSchema = z.enum([
  "kept_move_undated",
  "kept_move_not_after_erasure",
  "kept_contact_only",
  "kept_address_spelling",
]);
export type ReadingReason = z.infer<typeof readingReasonSchema>;
type KeptAccount = {
  erasedUserId: string;
  returnedUserId: string;
  erasureUpperBound: string;
  returnedCreatedAt: string;
  lastActiveAt: string;
};
export type ReturnedClassification =
  | {
      kind: "proven_return";
      reason: "linked_scrubbed_owner_then_new_account";
      erasedUserId: string;
      returnedUserId: string;
      erasureUpperBound: string;
      returnedCreatedAt: string;
    }
  | (KeptAccount & {
      kind: "kept_account";
      reason: "address_moved_to_kept_account_after_erasure";
      moveProof: MoveProof;
      /** The address moved no earlier than this. */
      movedAfter: string;
    })
  /** Every other condition holds, but the records can't show when the address
   * moved. Only a person who has read the case can lift it. */
  | (KeptAccount & { kind: "kept_needs_reading"; reason: ReadingReason })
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
        | "kept_not_active_since"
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
        | "replaced_address_not_owners"
        | "duplicate_binding";
    };

/** How long before the deletion's last write its own opt-out may be. */
const DELETION_OPT_OUT_WINDOW_MS = 5 * 60_000;
/** Since 2026-11-25 a deletion also replaces the address on every opt-out the
 * account has. Before that it left them alone, so an older one proves nothing by
 * still having its address. One written since then that does isn't finished. */
const OPT_OUTS_REPLACED_FROM = "2026-11-26T00:00:00.000Z";

/**
 * The live account is older than the deletion, so its age proves nothing. The
 * address must have moved to it afterwards.
 *
 * `users.email` is unique in Rails, so the live account took the address after
 * the deleted one let go of it. That alone doesn't show the deletion freed it:
 * the deleted account may have changed address long before. So the move needs a
 * date of its own. Two records give one:
 *
 * - The opt-out the deletion wrote. DeleteUserService has always opted the user
 *   out first and replaced the address second, so the deleted account still had
 *   the address at that time. An account that was already unsubscribed gets no
 *   new row, and its older row dates nothing. This is strong evidence, not
 *   proof: an ordinary unsubscribe minutes before the deletion looks the same.
 * - A change request the live account never finished, made after the deletion.
 */
function classifyKeptAccount(
  subject: ReturnedSubject,
  owner: z.infer<typeof ownerSchema>,
  live: z.infer<typeof liveSchema>,
): ReturnedClassification {
  if (live.lastActiveAt === null || live.lastActiveAt <= owner.updatedAt)
    return { kind: "unproven", reason: "kept_not_active_since" };
  const kept = {
    erasedUserId: owner.railsUserId,
    returnedUserId: live.railsUserId,
    erasureUpperBound: owner.updatedAt,
    returnedCreatedAt: live.createdAt,
    lastActiveAt: live.lastActiveAt,
  };
  // An alias hashes differently and never gets here. Capitals and outer spaces don't.
  if (!live.plainAddress)
    return { kind: "kept_needs_reading", reason: "kept_address_spelling", ...kept };
  // An account linked through a contact alone was never seen holding the address.
  const own = subject.bindings.filter((binding) => binding.kind === "User");
  if (own.length === 0) return { kind: "kept_needs_reading", reason: "kept_contact_only", ...kept };
  // Rails only makes a request while the address is free, so an early one shows
  // the deleted account had let go of it before.
  if (live.addressRequestedAt.some((at) => at <= owner.updatedAt))
    return { kind: "kept_needs_reading", reason: "kept_move_not_after_erasure", ...kept };
  const optOut = own
    .flatMap(({ createdAt, replacement }) =>
      createdAt !== null && (replacement === "own" || createdAt < OPT_OUTS_REPLACED_FROM)
        ? createdAt
        : [],
    )
    .filter((at) => {
      const before = Date.parse(owner.updatedAt) - Date.parse(at);
      return before >= 0 && before <= DELETION_OPT_OUT_WINDOW_MS;
    })
    .toSorted()
    .at(-1);
  const request = live.addressRequestedAt.toSorted().at(-1);
  const reason = "address_moved_to_kept_account_after_erasure" as const;
  if (request !== undefined)
    return {
      kind: "kept_account",
      reason,
      moveProof: "leftover_change_request",
      movedAfter: request,
      ...kept,
    };
  if (optOut !== undefined)
    return {
      kind: "kept_account",
      reason,
      moveProof: "deletion_opt_out",
      movedAfter: optOut,
      ...kept,
    };
  return { kind: "kept_needs_reading", reason: "kept_move_undated", ...kept };
}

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
  // The row has another account's replacement address, so it can't vouch for this one.
  if (owned.some(({ binding }) => binding.replacement === "other"))
    return { kind: "ambiguous", reason: "replaced_address_not_owners" };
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
  if (owner.railsUserId === live.railsUserId)
    return { kind: "unproven", reason: "not_strictly_after_erasure" };
  if (live.createdAt <= owner.updatedAt) return classifyKeptAccount(subject, owner, live);
  return {
    kind: "proven_return",
    reason: "linked_scrubbed_owner_then_new_account",
    erasedUserId: owner.railsUserId,
    returnedUserId: live.railsUserId,
    erasureUpperBound: owner.updatedAt,
    returnedCreatedAt: live.createdAt,
  };
}
