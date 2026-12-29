import { createSuppressionCheck, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { DO_NOT_CONTACT_SOURCE } from "../db/erasure-suppression";
import { isMissingTableError } from "../db/missing-table";
import { reportSubscriptionAlert } from "../subscriptions/alerts";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  normalizeLegacyIdentityEmail,
} from "./legacy-identity-hmac";
import {
  legacyIdentityIndexReader,
  type CompletedRun,
  type LegacyIdentityHit,
  type RailsUserId,
  type SqlQueryClient,
} from "./legacy-identity-index";
import { isAsciiEmail, storedEmailIs } from "./stored-email";

/** Exactly "1" turns native sign-up routing on; anything else is off. */
export const NATIVE_SIGNUP_FLAG_ENV = "EGGHEAD_NATIVE_SIGNUP_ENABLED";

export function isNativeSignupEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env[NATIVE_SIGNUP_FLAG_ENV] === "1";
}

/** The index is trusted only while its newest *completed* load is this recent:
 * a stale or partial index could miss a Rails user and start a second identity.
 */
export const LEGACY_INDEX_MAX_AGE_MS = 72 * 60 * 60 * 1000;

/** Allowed clock skew between the loader host and this server. A completion
 * further in the future than this is not evidence of freshness.
 */
export const LEGACY_INDEX_MAX_SKEW_MS = 5 * 60 * 1000;

export type RailsRouteReason =
  | "flag_off"
  | "suppressed"
  | "index_unavailable"
  | "ambiguous_index"
  | "live_rails_subscription"
  /** The single Rails id already belongs to a CB user under another email. */
  | "rails_id_already_linked"
  /** An operator moved a member off this address (db/member-email-changes.ts). */
  | "former_address";

/**
 * Where a checkout-start email goes. Every variant must produce the same
 * neutral response to the browser ("we'll email you a link to continue"):
 * the route is server-side state, never a response body. `cb_link` carries the
 * Rails id for the server only.
 */
export type SignupRoute =
  | { readonly kind: "existing_cb_account" }
  | { readonly kind: "cb_new" }
  | { readonly kind: "cb_link"; readonly railsUserId: RailsUserId }
  | { readonly kind: "rails"; readonly reason: RailsRouteReason };

export type SignupRouteReaders = {
  /** Any suppression row, lifted or not. */
  readonly isSuppressed: (emailNormalized: string) => Promise<boolean>;
  /** The row was lifted, and the address wasn't erased again. Asked only when there is a row. */
  readonly isLifted: (emailNormalized: string) => Promise<boolean>;
  readonly cbUserExists: (emailNormalized: string) => Promise<boolean>;
  /** True when a recorded email change moved a member off this address. */
  readonly isFormerAddress: (emailNormalized: string) => Promise<boolean>;
  /** True when a CB user with a different email already holds this Rails id. */
  readonly railsIdHeldByOtherCbUser: (
    railsUserId: RailsUserId,
    emailNormalized: string,
  ) => Promise<boolean>;
  readonly legacyIndex: {
    /** Rows written by run `eligibleFromSeq` or a later run only. */
    readonly lookup: (
      emailNormalized: string,
      eligibleFromSeq: number,
    ) => Promise<readonly LegacyIdentityHit[]>;
    readonly newestCompletedRun: () => Promise<CompletedRun | null>;
    /** Fingerprint of this process's index key. */
    readonly keyFingerprint: () => Promise<string>;
  };
};

export type SignupRouteReadCode =
  | "suppression_read_failed"
  | "cb_user_read_failed"
  | "former_address_read_failed"
  | "index_read_failed";

/** A routing read failed. Carries a fixed code only: no message text, no
 * cause. Driver errors can quote SQL parameters, including the email.
 */
export class SignupRouteReadFailed extends Error {
  constructor(readonly code: SignupRouteReadCode) {
    super(`signup_route_read_failed: ${code}`);
    this.name = "SignupRouteReadFailed";
  }
}

const rails = (reason: RailsRouteReason): SignupRoute => ({ kind: "rails", reason });

/** Re-throws any failure as a value-free error. The original is dropped here
 * and never attached as a cause, logged or returned.
 */
async function guarded<T>(code: SignupRouteReadCode, read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    throw new SignupRouteReadFailed(code);
  }
}

type IndexReadFailure = "run_read_failed" | "key_refused" | "lookup_failed";

type IndexResult =
  | {
      readonly kind: "unavailable";
      readonly cause: IndexReadFailure | "no_run" | "stale" | "future" | "key_mismatch";
    }
  | { readonly kind: "hits"; readonly hits: readonly LegacyIdentityHit[] };

export async function readIndex(
  readers: SignupRouteReaders,
  emailNormalized: string,
  now: number,
): Promise<IndexResult> {
  let failure: IndexReadFailure = "run_read_failed";
  try {
    const run = await readers.legacyIndex.newestCompletedRun();
    if (run === null) return { kind: "unavailable", cause: "no_run" };
    if (now - run.completedAt > LEGACY_INDEX_MAX_AGE_MS)
      return { kind: "unavailable", cause: "stale" };
    if (run.completedAt - now > LEGACY_INDEX_MAX_SKEW_MS)
      return { kind: "unavailable", cause: "future" };
    // Loaded under a different key: every lookup would miss and send live Rails
    // subscribers to a new CB account. Treat it as no index.
    failure = "key_refused";
    if (run.keyFingerprint !== (await readers.legacyIndex.keyFingerprint()))
      return { kind: "unavailable", cause: "key_mismatch" };
    failure = "lookup_failed";
    return { kind: "hits", hits: await readers.legacyIndex.lookup(emailNormalized, run.seq) };
  } catch {
    // Only the stage is safe to report. Driver errors can include query values.
    return { kind: "unavailable", cause: failure };
  }
}

export async function resolveMembershipIdentity(
  input: { readonly emailNormalized: string; readonly now: number },
  readers: SignupRouteReaders,
): Promise<SignupRoute> {
  const { emailNormalized, now } = input;
  if (!emailNormalized || normalizeLegacyIdentityEmail(emailNormalized) !== emailNormalized)
    throw new TypeError("resolveSignupRoute expects a normalised email");
  // PR 172 H3: callers reject non-ASCII first; never route one.
  if (!isAsciiEmail(emailNormalized)) throw new TypeError("resolveSignupRoute expects ASCII");
  if (!Number.isFinite(now)) throw new TypeError("resolveSignupRoute expects a time");

  const hasAccount = () =>
    guarded("cb_user_read_failed", () => readers.cbUserExists(emailNormalized));
  const suppressed = await guarded("suppression_read_failed", () =>
    readers.isSuppressed(emailNormalized),
  );
  // A lift opens an address again for the account it has here, and for nobody new.
  if (
    suppressed &&
    !(
      (await guarded("suppression_read_failed", () => readers.isLifted(emailNormalized))) &&
      (await hasAccount())
    )
  )
    return rails("suppressed");
  // The index comes before the CB account check: an existing CB account with
  // a live Rails subscription or an unresolved Rails identity still goes to
  // Rails. The browser response is identical either way.
  const index = await readIndex(readers, emailNormalized, now);
  if (index.kind === "unavailable") {
    try {
      reportSubscriptionAlert("signup-index-unavailable", { cause: index.cause });
    } catch {
      // A logging failure must not interrupt the fallback.
    }
    return rails("index_unavailable");
  }
  const ids = new Set(index.hits.map((hit) => hit.railsUserId));
  if (ids.size > 1) return rails("ambiguous_index");
  if (index.hits.some((hit) => hit.hasLiveRailsSubscription))
    return rails("live_rails_subscription");
  const isFormerAddress = () =>
    guarded("former_address_read_failed", () => readers.isFormerAddress(emailNormalized));
  const [only] = ids;
  if (
    only !== undefined &&
    (await guarded("cb_user_read_failed", () =>
      readers.railsIdHeldByOtherCbUser(only, emailNormalized),
    ))
  )
    // An operator's move leaves the member's Rails id on their account, so the
    // index can still list the address they left. That is a former address.
    return rails((await isFormerAddress()) ? "former_address" : "rails_id_already_linked");
  if (await hasAccount()) return { kind: "existing_cb_account" };
  // A lifted address whose account went away since the first look.
  if (suppressed) return rails("suppressed");
  // After the account check: a member who holds this address now keeps it. With
  // no holder, a sign-up here would start a second account beside the member's.
  if (await isFormerAddress()) return rails("former_address");
  return only === undefined ? { kind: "cb_new" } : { kind: "cb_link", railsUserId: only };
}

/**
 * Read-only start-time routing. The flag is read from `process.env` on every
 * call; there is no parameter or factory that can turn it on. Off unless the
 * environment says exactly "1". Writes nothing, sends nothing. Suppression,
 * CB user and former-address read failures throw SignupRouteReadFailed (never
 * evidence of permission); index failures degrade to Rails.
 */
export async function resolveSignupRoute(
  input: { readonly emailNormalized: string; readonly now: number },
  readers: SignupRouteReaders,
): Promise<SignupRoute> {
  if (!isNativeSignupEnabled(process.env)) return rails("flag_off");
  return resolveMembershipIdentity(input, readers);
}

/**
 * Fulfilment only: the same reads for a buyer who has already paid. A paid
 * native session finishes even after the flag is switched off, so this never
 * returns `flag_off`. Callers must have verified the paid Stripe session.
 */
export function resolvePaidSignupRoute(
  input: { readonly emailNormalized: string; readonly now: number },
  readers: SignupRouteReaders,
): Promise<SignupRoute> {
  return resolveMembershipIdentity(input, readers);
}

const presence = z.array(z.object({ present: z.literal(1) }));
const storedEmails = z.array(z.object({ email: z.string() }));

/**
 * MySQL readers over one CB connection or pool. Keys come from `process.env`.
 * In production pass getMembershipSqlClient(): the membership writer's guarded
 * primary pool, never a cached replica, so a fresh erasure is seen. Each
 * statement here is in its reviewed list; the auth facade would refuse them. Every method rethrows any failure as a value-free
 * SignupRouteReadFailed, independently of the router's own guards.
 */
export function mysqlSignupRouteReaders(client: SqlQueryClient): SignupRouteReaders {
  const suppression = createSuppressionCheck({
    purpose: "access",
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    // Ignores liftedAt: the router asks isLifted, and then for an account.
    contains: async (hmac) => {
      const [rows] = await client.query(
        "SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ? LIMIT 1",
        [hmac],
      );
      return presence.parse(rows).length > 0;
    },
  });
  const index = legacyIdentityIndexReader(client);
  return {
    isSuppressed: (emailNormalized) =>
      guarded("suppression_read_failed", () => suppression(emailNormalized)),
    isLifted: (emailNormalized) =>
      guarded("suppression_read_failed", async () => {
        const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
        // Without a key isSuppressed has already refused, with its alert.
        if (!key) return false;
        const [rows] = await client.query(
          "SELECT 1 AS present FROM egghead_ErasureSuppression WHERE hmac = ? AND source <> ? AND liftedAt IS NOT NULL AND (reErasedAt IS NULL OR reErasedAt < liftedAt) LIMIT 1",
          [await suppressionHmac(emailNormalized, key), DO_NOT_CONTACT_SOURCE],
        );
        return presence.parse(rows).length > 0;
      }),
    cbUserExists: (emailNormalized) =>
      guarded("cb_user_read_failed", async () => {
        // The collation folds accents and case, so only an exact row counts
        // (PR 172 H3); a folded match is no account, and fulfilment holds it.
        const [rows] = await client.query(
          "SELECT email FROM egghead_User WHERE email = ? LIMIT 1",
          [emailNormalized],
        );
        return storedEmails.parse(rows).some((row) => storedEmailIs(row.email, emailNormalized));
      }),
    isFormerAddress: (emailNormalized) =>
      guarded("former_address_read_failed", async () => {
        const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
        if (!key) throw new Error("Suppression key is missing");
        const hmac = await suppressionHmac(emailNormalized, key);
        // The states are FORMER_ADDRESS_STATES.
        const [rows] = await client
          .query(
            "SELECT 1 AS present FROM egghead_MemberEmailChange WHERE oldHmac = ? AND state IN ('stripe_pending', 'done') LIMIT 1",
            [hmac],
          )
          .catch((error: unknown) => {
            // Before the reviewed DDL there are no recorded changes.
            if (isMissingTableError(error)) return [[]];
            throw error;
          });
        return presence.parse(rows).length > 0;
      }),
    railsIdHeldByOtherCbUser: (railsUserId, emailNormalized) =>
      guarded("cb_user_read_failed", async () => {
        // Compared here, not by `email <> ?`, which the collation would fold.
        const [rows] = await client.query(
          "SELECT email FROM egghead_User WHERE legacyRailsUserId = ? LIMIT 1",
          [railsUserId],
        );
        return storedEmails.parse(rows).some((row) => !storedEmailIs(row.email, emailNormalized));
      }),
    legacyIndex: {
      // Key parsed per call: a missing, malformed or reused key degrades to Rails.
      lookup: (emailNormalized, eligibleFromSeq) =>
        guarded("index_read_failed", async () =>
          index.lookup(
            await legacyIdentityHmac(emailNormalized, await legacyIdentityKey(process.env)),
            eligibleFromSeq,
          ),
        ),
      newestCompletedRun: () => guarded("index_read_failed", () => index.newestCompletedRun()),
      keyFingerprint: () =>
        guarded("index_read_failed", async () =>
          legacyIdentityKeyFingerprint(await legacyIdentityKey(process.env)),
        ),
    },
  };
}
