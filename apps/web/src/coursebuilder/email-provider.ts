import type { EmailConfig } from "@auth/core/providers/email";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getAuthCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage, type DeferredLoginOnlyStorage } from "../server/beta-auth-storage";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { deferLoginOnlyDelivery } from "./login-only-deferred-work";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { isAuthEnabled, isBetaAuthEnabled, requireBetaAuthSuppressionKey } from "./auth-capability";
import { getEnv } from "../env";
import {
  formatMagicSignInLink,
  isEmailDeliveryEnabled,
  refuseSyntheticLoginOnlyDelivery,
  sendThroughPostmark,
  type OutboundEmail,
} from "./email-delivery";
import { EmailUnansweredError } from "./email-failure";
import { SELF_SIGN_IN_ALLOWANCE_MS, type SelfServiceAllowance } from "./erasure-self-service";
import { bindSelfServiceVerification } from "./self-service-verification";

const EGGHEAD_SIGN_IN_SUBJECT = "Log in to egghead";
const SUPPRESSED_EMAIL_API_KEY = "email-delivery-suppressed";

type PostmarkEmailProviderOptions = { apiKey: string | undefined; from: string };
type VerificationAuthorization =
  | { kind: "strict" }
  | { kind: "self_service"; allowance: SelfServiceAllowance; secret: string };

/** The email with a sign-in link, for every link that signs somebody in. */
export async function signInEmail(input: {
  readonly to: string;
  readonly from: string;
  readonly url: string;
}): Promise<OutboundEmail> {
  const email = PostPurchaseLoginEmail({
    email: input.to,
    host: new URL(input.url).host,
    previewText: EGGHEAD_SIGN_IN_SUBJECT,
    siteName: "egghead",
    url: input.url,
  });
  const [html, text] = await Promise.all([render(email), render(email, { plainText: true })]);
  return { from: input.from, to: input.to, subject: EGGHEAD_SIGN_IN_SUBJECT, text, html };
}

async function hasSignInIdentity(
  identifier: string,
  betaAuth: boolean,
  deferred?: DeferredLoginOnlyStorage,
) {
  if (isLoginOnlyCanary()) {
    if (!deferred) throw new Error("Deferred login-only storage is required");
    return Boolean(await deferred.getUserByEmail(identifier));
  }
  if (!betaAuth) {
    const adapter = getAuthCourseBuilderAdapter();
    const user =
      process.env["CREATE_USER_ON_LOGIN"] === "false"
        ? await adapter.getUserByEmail?.(identifier)
        : await adapter.findOrCreateUser(identifier);
    return Boolean(user);
  }
  const adapter = getBetaAuthStorage();
  if (!adapter.getUserByEmail) throw new Error("Auth identity storage is unavailable");
  return Boolean(await adapter.getUserByEmail(identifier));
}

export function createPostmarkEmailProvider(
  { apiKey, from }: PostmarkEmailProviderOptions,
  authorization: VerificationAuthorization = { kind: "strict" },
) {
  // The self-service branch is private to the capability-bound callback below.
  // No public endpoint, global provider or server-email helper gets that closure.
  async function deliverWithStorage(
    identifier: string,
    url: string,
    deferred?: DeferredLoginOnlyStorage,
  ) {
    if (!isAuthEnabled()) return;
    requireBetaAuthSuppressionKey();
    if (isLoginOnlyCanary()) requireConstrainedAuth();
    const betaAuth = isBetaAuthEnabled();
    if (betaAuth && !isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) return;
    const check = isLoginOnlyCanary()
      ? deferred?.isSuppressed
      : betaAuth || authorization.kind === "strict"
        ? runtimeSuppressionCheck("access")
        : async () => false;
    if (!check) throw new Error("Deferred login-only storage is required");
    if (await check(identifier)) return;
    // Preserve the private nonce allowance for approved re-registration.
    // Canary identity reads still require the explicit deferred capability.
    if (
      (authorization.kind === "strict" || betaAuth || isLoginOnlyCanary()) &&
      !(await hasSignInIdentity(identifier, betaAuth, deferred))
    )
      return;
    const email = await signInEmail({ to: identifier, from, url });
    // Rendering/token issuance is not permission to deliver later. Re-read the
    // applicable ledger immediately before the external transport.
    if (await check(identifier)) return;
    if (!isEmailDeliveryEnabled(getEnv("SEND_EMAILS"))) {
      if (isLoginOnlyCanary()) throw new Error("Login-only email delivery is disabled");
      console.info(formatMagicSignInLink(url));
      return;
    }
    if (!apiKey) throw new Error("SEND_EMAILS=true requires POSTMARK_API_KEY");
    await refuseSyntheticLoginOnlyDelivery(identifier);
    // Self-service may have no block list in `check`, so it never lifts Postmark's hold.
    const liftHold = authorization.kind === "strict" ? deferred?.liftHold : undefined;
    await sendThroughPostmark(email, { apiKey, isSuppressed: check, liftHold });
  }
  async function sendSignInEmail(identifier: string, url: string) {
    return deliverWithStorage(identifier, url);
  }
  const deliver: EmailConfig["sendVerificationRequest"] = ({ identifier, url }) =>
    sendSignInEmail(identifier, url);
  const strictDeliver: EmailConfig["sendVerificationRequest"] = async (request) => {
    if (!isLoginOnlyCanary()) return deliver(request);
    requireConstrainedAuth();
    // Join Auth.js's parallel provider/adapter calls in the current request.
    // Its one after task commits token + binding before rendering or sending.
    // `storage` is optional so that the delivery itself refuses when it's missing.
    deferLoginOnlyDelivery(async (storage?: DeferredLoginOnlyStorage) => {
      try {
        await deliverWithStorage(request.identifier, request.url, storage);
      } catch (error) {
        if (!(error instanceof EmailUnansweredError)) await storage?.giveBackEmail();
        throw error;
      }
    });
  };
  return PostmarkProvider({
    apiKey: apiKey ?? SUPPRESSED_EMAIL_API_KEY,
    from,
    ...(isBetaAuthEnabled() || isLoginOnlyCanary()
      ? { normalizeIdentifier: normalizeBetaAuthEmail }
      : {}),
    ...(authorization.kind === "self_service" ? { maxAge: SELF_SIGN_IN_ALLOWANCE_MS / 1000 } : {}),
    sendVerificationRequest:
      authorization.kind === "strict"
        ? strictDeliver
        : bindSelfServiceVerification({
            allowance: authorization.allowance,
            secret: authorization.secret,
            deliver,
          }),
  });
}
