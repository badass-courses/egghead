import { normalizeSuppressionEmail, type SuppressionCheck } from "./erasure-suppression";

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
    if (input.keyConfigured()) return input.ordinary(email);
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
