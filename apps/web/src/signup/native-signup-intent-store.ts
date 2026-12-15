import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { erasureSuppression } from "../db/erasure-suppression";
import { nativeSignupIntents } from "../db/native-signup-intents";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import {
  NATIVE_SIGNUP_RETENTION_GRACE_MS,
  signupCheckoutIdentifier,
} from "./native-signup-identifiers";

type Database = ReturnType<typeof getMembershipDatabase>;

/** A checkout link is good for one click within this window. */
export const SIGNUP_CHECKOUT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const OPEN_STATES = ["started", "session_open"] as const;
const HMAC = /^[0-9a-f]{64}$/;
const LINK = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

/** Value-free: never carries an email, HMAC, token or driver cause. */
export class NativeSignupStoreError extends Error {
  constructor(readonly code: "invalid_input" | "store_failed") {
    super(`Native signup store: ${code}`);
    this.name = "NativeSignupStoreError";
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The opaque link value: the intent id and a 256-bit secret. Only the
 * secret's SHA-256 is stored, so a database read cannot mint a click.
 */
export function parseSignupLinkToken(value: unknown) {
  const match = typeof value === "string" ? LINK.exec(value) : null;
  const intentId = match?.[1];
  const secret = match?.[2];
  if (!intentId || !secret || !z.uuid().safeParse(intentId).success) return null;
  return { intentId, secretHash: sha256(secret) };
}

export type IssueCheckoutLink =
  /** Send this link value in the "continue to checkout" email. */
  | { readonly kind: "issued"; readonly linkToken: string }
  /** A paid intent awaits review: issue nothing; support owns the follow-up. */
  | { readonly kind: "parked" };

/**
 * One writer transaction per start. Expires and prunes dead intents first
 * (opportunistic retention), locks this identity's intent row, refreshes or
 * creates it, then replaces its single checkout token. Reissuing invalidates
 * an earlier unclicked link. No Stripe call and no email here.
 */
export async function issueSignupCheckoutLink(
  database: Database,
  input: { readonly identityHmac: string; readonly emailNormalized: string; readonly now: Date },
): Promise<IssueCheckoutLink> {
  if (!HMAC.test(input.identityHmac) || !input.emailNormalized)
    throw new NativeSignupStoreError("invalid_input");
  const now = input.now;
  const expiresAt = new Date(now.getTime() + SIGNUP_CHECKOUT_TOKEN_TTL_MS);
  const secret = randomBytes(32).toString("base64url");
  try {
    return await database.transaction(async (tx) => {
      await expireNativeSignupIntents(tx, now);
      const [intent] = await tx
        .select({ intentId: nativeSignupIntents.intentId, state: nativeSignupIntents.state })
        .from(nativeSignupIntents)
        .where(eq(nativeSignupIntents.identityHmac, input.identityHmac))
        .for("update");
      if (intent?.state === "parked") return { kind: "parked" } as const;
      // A fulfilled intent whose account was later removed starts over.
      const intentId = intent && intent.state !== "fulfilled" ? intent.intentId : randomUUID();
      if (intent)
        await tx
          .update(nativeSignupIntents)
          .set({
            intentId,
            email: input.emailNormalized,
            state: intent.state === "fulfilled" ? "started" : intent.state,
            expiresAt,
            updatedAt: now,
          })
          .where(eq(nativeSignupIntents.identityHmac, input.identityHmac));
      else
        await tx.insert(nativeSignupIntents).values({
          identityHmac: input.identityHmac,
          intentId,
          email: input.emailNormalized,
          state: "started",
          expiresAt,
          createdAt: now,
          updatedAt: now,
        });
      const identifier = signupCheckoutIdentifier(input.identityHmac);
      await tx.delete(verificationTokens).where(eq(verificationTokens.identifier, identifier));
      await tx
        .insert(verificationTokens)
        .values({ identifier, token: sha256(secret), expires: expiresAt, createdAt: now });
      return { kind: "issued", linkToken: `${intentId}.${secret}` } as const;
    });
  } catch (error) {
    if (error instanceof NativeSignupStoreError) throw error;
    throw new NativeSignupStoreError("store_failed");
  }
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Most identities one retention run removes; the rest go on the next run. */
const RETENTION_BATCH = 100;

/** Reviewed retention, run inside every start and fulfilment write:
 * - an unfulfilled intent loses its email at expiry;
 * - it is deleted NATIVE_SIGNUP_RETENTION_GRACE_MS after expiry;
 * - any intent whose identity now has an unlifted suppression row is deleted
 *   at once, whatever its state. The CB erasure pass only reaches subjects with
 *   a CB user, so this closes the guest-who-never-paid gap.
 * A removed intent takes its checkout token with it.
 */
export async function expireNativeSignupIntents(tx: Transaction, now: Date) {
  const dead = await tx
    .select({ identityHmac: nativeSignupIntents.identityHmac })
    .from(nativeSignupIntents)
    .where(
      and(
        inArray(nativeSignupIntents.state, [...OPEN_STATES]),
        lt(
          nativeSignupIntents.expiresAt,
          new Date(now.getTime() - NATIVE_SIGNUP_RETENTION_GRACE_MS),
        ),
      ),
    )
    .limit(RETENTION_BATCH);
  const erased = await tx
    .select({ identityHmac: nativeSignupIntents.identityHmac })
    .from(nativeSignupIntents)
    .innerJoin(
      erasureSuppression,
      and(
        eq(erasureSuppression.hmac, nativeSignupIntents.identityHmac),
        isNull(erasureSuppression.liftedAt),
      ),
    )
    .limit(RETENTION_BATCH);
  // The writer allows at most 100 IN placeholders per statement.
  const gone = [...new Set([...erased, ...dead].map((row) => row.identityHmac))].slice(
    0,
    RETENTION_BATCH,
  );
  if (gone.length) {
    await tx
      .delete(verificationTokens)
      .where(inArray(verificationTokens.identifier, gone.map(signupCheckoutIdentifier)));
    await tx.delete(nativeSignupIntents).where(inArray(nativeSignupIntents.identityHmac, gone));
  }
  await tx
    .update(nativeSignupIntents)
    .set({ email: null, updatedAt: now })
    .where(
      and(
        inArray(nativeSignupIntents.state, [...OPEN_STATES]),
        lt(nativeSignupIntents.expiresAt, now),
        isNotNull(nativeSignupIntents.email),
      ),
    );
}
