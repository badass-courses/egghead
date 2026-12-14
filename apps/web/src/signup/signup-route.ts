import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import type { Connection, Pool } from "mysql2/promise";
import { z } from "zod";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  normalizeLegacyIdentityEmail,
} from "./legacy-identity-hmac";
import {
  legacyIdentityIndexReader,
  type LegacyIdentityHit,
  type RailsUserId,
} from "./legacy-identity-index";

/** Exactly "1" turns native sign-up routing on; anything else is off. */
export const NATIVE_SIGNUP_FLAG_ENV = "EGGHEAD_NATIVE_SIGNUP_ENABLED";

export function isNativeSignupEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env[NATIVE_SIGNUP_FLAG_ENV] === "1";
}

/** An index whose newest refresh is older than this is treated as unavailable:
 * a stale miss would wrongly start a fresh CB identity for a Rails user.
 */
export const LEGACY_INDEX_MAX_AGE_MS = 72 * 60 * 60 * 1000;

export type RailsRouteReason =
  | "flag_off"
  | "suppressed"
  | "index_unavailable"
  | "ambiguous_index"
  | "live_rails_subscription"
  /** The single Rails id already belongs to a CB user under another email. */
  | "rails_id_already_linked";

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
  /** Lifted or not, any suppression row routes to Rails until slice 2. */
  readonly isSuppressed: (emailNormalized: string) => Promise<boolean>;
  readonly cbUserExists: (emailNormalized: string) => Promise<boolean>;
  readonly cbUserLinkedToRailsId: (railsUserId: RailsUserId) => Promise<boolean>;
  readonly legacyIndex: {
    readonly lookup: (emailNormalized: string) => Promise<readonly LegacyIdentityHit[]>;
    readonly newestRefreshedAt: () => Promise<number | null>;
  };
};

export type SignupRouteDeps = {
  readonly enabled: boolean;
  readonly readers: SignupRouteReaders;
};

const rails = (reason: RailsRouteReason): SignupRoute => ({ kind: "rails", reason });

type IndexResult =
  | { readonly kind: "unavailable" }
  | { readonly kind: "hits"; readonly hits: readonly LegacyIdentityHit[] };

async function readIndex(
  readers: SignupRouteReaders,
  emailNormalized: string,
  now: number,
): Promise<IndexResult> {
  try {
    const newest = await readers.legacyIndex.newestRefreshedAt();
    if (newest === null || now - newest > LEGACY_INDEX_MAX_AGE_MS) return { kind: "unavailable" };
    return { kind: "hits", hits: await readers.legacyIndex.lookup(emailNormalized) };
  } catch {
    // Missing key, missing table or a failed read: keep the buyer moving on Rails.
    return { kind: "unavailable" };
  }
}

/**
 * Read-only start-time routing. Writes nothing and sends nothing.
 * Suppression and CB user read failures propagate (never evidence of
 * permission); only index failures degrade to Rails.
 */
export async function resolveSignupRoute(
  input: { readonly emailNormalized: string; readonly now: number },
  deps: SignupRouteDeps,
): Promise<SignupRoute> {
  if (!deps.enabled) return rails("flag_off");
  const { emailNormalized, now } = input;
  if (!emailNormalized || normalizeLegacyIdentityEmail(emailNormalized) !== emailNormalized)
    throw new TypeError("resolveSignupRoute expects a normalised email");
  if (!Number.isFinite(now)) throw new TypeError("resolveSignupRoute expects a time");

  const { readers } = deps;
  if (await readers.isSuppressed(emailNormalized)) return rails("suppressed");
  if (await readers.cbUserExists(emailNormalized)) return { kind: "existing_cb_account" };

  const index = await readIndex(readers, emailNormalized, now);
  if (index.kind === "unavailable") return rails("index_unavailable");
  const ids = new Set(index.hits.map((hit) => hit.railsUserId));
  const [only] = ids;
  if (only === undefined) return { kind: "cb_new" };
  if (ids.size > 1) return rails("ambiguous_index");
  if (index.hits.some((hit) => hit.hasLiveRailsSubscription))
    return rails("live_rails_subscription");
  if (await readers.cbUserLinkedToRailsId(only)) return rails("rails_id_already_linked");
  return { kind: "cb_link", railsUserId: only };
}

type QueryClient = Pick<Connection, "query"> | Pick<Pool, "query">;
const presence = z.array(z.object({ present: z.literal(1) }));

/**
 * MySQL readers over one CB connection or pool. Pass the primary-pinned auth
 * pool in production, never a cached replica, so a fresh erasure is seen.
 */
export function mysqlSignupRouteReaders(
  client: QueryClient,
  env: Readonly<Record<string, string | undefined>>,
): SignupRouteReaders {
  const suppression = createSuppressionCheck({
    purpose: "access",
    key: () => env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    // Deliberately ignores liftedAt: a lift restores Rails access, not CB sign-up.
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
    isSuppressed: suppression,
    async cbUserExists(emailNormalized) {
      const [rows] = await client.query(
        "SELECT 1 AS present FROM egghead_User WHERE email = ? LIMIT 1",
        [emailNormalized],
      );
      return presence.parse(rows).length > 0;
    },
    async cbUserLinkedToRailsId(railsUserId) {
      const [rows] = await client.query(
        "SELECT 1 AS present FROM egghead_User WHERE legacyRailsUserId = ? LIMIT 1",
        [railsUserId],
      );
      return presence.parse(rows).length > 0;
    },
    legacyIndex: {
      async lookup(emailNormalized) {
        // Parsed per call: a missing or malformed key degrades to Rails, never to cb_new.
        return index.lookup(await legacyIdentityHmac(emailNormalized, legacyIdentityKey(env)));
      },
      newestRefreshedAt: () => index.newestRefreshedAt(),
    },
  };
}
