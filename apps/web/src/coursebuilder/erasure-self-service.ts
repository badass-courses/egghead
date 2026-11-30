import type { VerificationToken } from "@auth/core/adapters";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";

export const SELF_SIGN_IN_ALLOWANCE_MS = 15 * 60 * 1000;
export const SELF_SIGN_IN_QUOTA_MS = 24 * 60 * 60 * 1000;
export type LiftEvent = { event: "erasure_suppression_lifted"; at: string; source: "self sign-in" };
export type SelfServiceStore = {
  reserve: (input: {
    hmac: string;
    nonce: string;
    at: Date;
    expiresAt: Date;
    rateLimitBefore: Date;
  }) => Promise<"reserved" | "limited" | "not_suppressed">;
  /** Claim the unused allowance and persist its token in the SAME transaction. */
  createToken: (input: {
    hmac: string;
    nonce: string;
    at: Date;
    token: VerificationToken;
  }) => Promise<VerificationToken>;
  lift: (input: { hmac: string; at: Date }) => Promise<boolean>;
};
export type SelfServiceAllowance = {
  issue: (token: VerificationToken) => Promise<VerificationToken>;
  deliver: (token: VerificationToken, send: () => Promise<void>) => Promise<void>;
};
type PreparedSignIn =
  | { kind: "ordinary" }
  | { kind: "limited" }
  | { kind: "allowed"; allowance: SelfServiceAllowance };

/** State sketch (XState): suppressed -> allowance -> link_pending -> lifted.
 * Quota survives allowance expiry. Only the own-form boundary gets an allowance
 * capability; neither a global adapter nor a public endpoint reads one by email.
 * Its two request-local child machines memoize token persistence and delivery,
 * including rejection, so concurrent Auth.js callbacks cannot mint or send twice.
 */
export function createErasureSelfService(input: {
  store: SelfServiceStore;
  key: () => string | undefined;
  nonce: () => string;
  now?: () => Date;
  log?: (event: LiftEvent) => void;
}) {
  const now = input.now ?? (() => new Date());
  async function prepare(email: string): Promise<PreparedSignIn> {
    if (!normalizeSuppressionEmail(email)) throw new Error("Sign-in identity missing");
    const key = input.key();
    // Preserve the existing missing-key send policy; no suppression write is possible.
    if (!key) return { kind: "ordinary" };
    const hmac = await suppressionHmac(email, key);
    const at = now();
    const nonce = input.nonce();
    const expiresAt = new Date(at.getTime() + SELF_SIGN_IN_ALLOWANCE_MS);
    const reservation = await input.store.reserve({
      hmac,
      nonce,
      at,
      expiresAt,
      rateLimitBefore: new Date(at.getTime() - SELF_SIGN_IN_QUOTA_MS),
    });
    if (reservation === "not_suppressed") return { kind: "ordinary" };
    if (reservation === "limited") return { kind: "limited" };
    type TokenState =
      | { kind: "unused" }
      | { kind: "started"; fingerprint: string; result: Promise<VerificationToken> };
    type MailState = { kind: "unused" } | { kind: "started"; result: Promise<void> };
    let tokenState: TokenState = { kind: "unused" };
    let mailState: MailState = { kind: "unused" };
    const issue = (token: VerificationToken): Promise<VerificationToken> => {
      if (normalizeSuppressionEmail(token.identifier) !== normalizeSuppressionEmail(email)) {
        return Promise.reject(new Error("Sign-in allowance identity mismatch"));
      }
      const fingerprint = JSON.stringify([
        token.identifier,
        token.token,
        token.expires.toISOString(),
      ]);
      if (tokenState.kind === "started") {
        return tokenState.fingerprint === fingerprint
          ? tokenState.result
          : Promise.reject(new Error("Sign-in allowance already used"));
      }
      const result = input.store.createToken({ hmac, nonce, at: now(), token });
      tokenState = { kind: "started", fingerprint, result };
      return result;
    };
    return {
      kind: "allowed",
      allowance: {
        issue,
        deliver: async (token, send) => {
          // Persist before delivery, unlike Auth.js's concurrent default callbacks.
          await issue(token);
          if (mailState.kind === "started") return mailState.result;
          const result = send();
          mailState = { kind: "started", result };
          return result;
        },
      },
    };
  }
  async function complete(email: string) {
    const key = input.key();
    if (!key) return;
    const hmac = await suppressionHmac(email, key);
    const at = now();
    if (await input.store.lift({ hmac, at })) {
      const event: LiftEvent = {
        event: "erasure_suppression_lifted",
        at: at.toISOString(),
        source: "self sign-in",
      };
      (input.log ?? ((value) => console.info(JSON.stringify(value))))(event);
    }
  }
  return { prepare, complete };
}

/** Called only by the validated form server action, never the public auth route. */
export async function runOwnFormEmailSignIn<Result>(input: {
  email: string;
  service: Pick<ReturnType<typeof createErasureSelfService>, "prepare">;
  signIn: (allowance: SelfServiceAllowance | null) => Promise<Result>;
  checkEmail: () => Promise<Result>;
}): Promise<Result> {
  const prepared = await input.service.prepare(input.email);
  if (prepared.kind === "limited") return input.checkEmail();
  return input.signIn(prepared.kind === "allowed" ? prepared.allowance : null);
}
