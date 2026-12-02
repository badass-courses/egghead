import { normalizeSuppressionEmail, type SuppressionCheck } from "./erasure-suppression";

/** Standard requested email keeps Ruby's identity, including composition and
 * per-code-point case mapping. Reject recipient/header separators rather than
 * silently rewriting one address into another. Beta's stricter parser is separate.
 */
export function normalizeRequestedEmailIdentifier(value: string): string {
  const normalized = normalizeSuppressionEmail(value);
  if (!/^[^\s@,;\p{Cc}]+@[^\s@,;\p{Cc}]+$/u.test(normalized))
    throw new Error("Invalid email address");
  return normalized;
}

type IdentityRefusalReason = "configuration" | "suppressed";
const identityMessages = {
  configuration: "erasure_suppression: identity configuration missing",
  suppressed: "erasure_suppression: identity operation refused",
};

export class ErasureIdentityRefusal extends Error {
  readonly code = "EGGHEAD_ERASURE_IDENTITY_REFUSAL";
  readonly reason: IdentityRefusalReason;
  constructor(reason: IdentityRefusalReason) {
    super(identityMessages[reason]);
    this.name = "ErasureIdentityRefusal";
    this.reason = reason;
  }
}

/** Survives SDK step serialization without swallowing unrelated faults. */
export function erasureIdentityRefusalReason(error: unknown): IdentityRefusalReason | null {
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    // Inngest's real StepError deserializer drops unknown subclass names,
    // custom fields and codes. Match only these exact owned messages, never
    // an arbitrary prefix or provider error text.
    if ("message" in current) {
      if (current.message === identityMessages.configuration) return "configuration";
      if (current.message === identityMessages.suppressed) return "suppressed";
    }
    if (
      ("code" in current && current.code === "EGGHEAD_ERASURE_IDENTITY_REFUSAL") ||
      ("name" in current && current.name === "ErasureIdentityRefusal")
    ) {
      const reason = "reason" in current ? current.reason : undefined;
      return reason === "configuration" ? reason : "suppressed";
    }
    seen.add(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return null;
}

export function isErasureIdentityRefusal(error: unknown): boolean {
  return erasureIdentityRefusalReason(error) !== null;
}

/** Read-only candidate selection for degraded requested email. The installed
 * SDK's keyed lookup deliberately uses NFC/contextual JS lowercasing. That
 * would lose a Rails sigma or conflate composition here, so use its database
 * candidates with Ruby-compatible equality instead. Never log candidate ids.
 */
export function requestedEmailCandidateLookup<User extends { email: string }>(
  read: (email: string) => Promise<readonly User[]>,
) {
  return async (email: string): Promise<User | null> => {
    const key = normalizeSuppressionEmail(email);
    if (!key) return null;
    const matches = (await read(key)).filter(
      (user) => normalizeSuppressionEmail(user.email) === key,
    );
    if (matches.length > 1) {
      console.warn(
        `erasure_suppression: requested_link_ambiguous_identity count=${matches.length}`,
      );
      return null;
    }
    return matches[0] ?? null;
  };
}

/** Existing-only degraded email capability. Never use for OAuth or webhooks.
 * State sketch: keyed -> ordinary checks; missing key -> lookup -> existing
 * exact identity -> requested link; unknown/mismatch -> logged refusal.
 * This reads an existing account; it never creates a user or lifts a tombstone.
 */
export function requestedEmailLookup<User extends { email: string }>(input: {
  keyConfigured: () => boolean;
  ordinary: (email: string) => Promise<User | null>;
  existing: (email: string) => Promise<User | null>;
  log?: (message: string) => void;
}) {
  return async (email: string): Promise<User | null> => {
    // Keep the SDK's keyed NFC result when it has one. An exact existing Rails
    // identity is a read-only fallback when contextual sigma made that miss.
    if (input.keyConfigured()) return (await input.ordinary(email)) ?? input.existing(email);
    const user = await input.existing(email);
    if (!user || normalizeSuppressionEmail(user.email) !== normalizeSuppressionEmail(email)) {
      (input.log ?? console.warn)(
        "erasure_suppression: requested_link_existing_user_required count=1",
      );
      return null;
    }
    return user;
  };
}

type LinkedOAuthAccount = {
  type: string;
  provider: string;
  providerAccountId: string;
};

/** Missing-key authentication may read an existing provider link, never infer
 * one from an email or create a new link. Match the actual linked user too.
 */
export async function existingLinkedOAuth(input: {
  account: LinkedOAuthAccount | null | undefined;
  userId: string | undefined;
  getLinked: (account: {
    provider: string;
    providerAccountId: string;
  }) => Promise<{ id: string } | null | undefined>;
}): Promise<boolean> {
  if (!input.account || !input.userId || !["oauth", "oidc"].includes(input.account.type))
    return false;
  const linked = await input.getLinked({
    provider: input.account.provider,
    providerAccountId: input.account.providerAccountId,
  });
  return linked?.id === input.userId;
}

/** Optional tombstone registration blocking is explicit, not implied by mail.
 * Missing keys always refuse; keyed lookups preserve the installed adapter's
 * existing exact-email/NFC compatibility contract.
 */
export function guardEmailOperation<Rest extends unknown[], Result>(
  check: SuppressionCheck,
  operation: (email: string, ...rest: Rest) => Promise<Result>,
  blockRegistration: () => boolean,
  keyConfigured: () => boolean,
) {
  return async (email: string, ...rest: Rest): Promise<Result> => {
    if (!keyConfigured()) throw new ErasureIdentityRefusal("configuration");
    if (blockRegistration() && (await check(email))) throw new ErasureIdentityRefusal("suppressed");
    return operation(email, ...rest);
  };
}
