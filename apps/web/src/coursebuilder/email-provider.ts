import type { EmailConfig } from "@auth/core/providers/email";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage, type DeferredLoginOnlyStorage } from "../server/beta-auth-storage";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { deferLoginOnlyDelivery } from "./login-only-deferred-work";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { isAuthEnabled, isBetaAuthEnabled } from "./auth-capability";
import { formatMagicSignInLink, sendEmail, sendSignInEmail } from "./email-delivery";
import { SELF_SIGN_IN_ALLOWANCE_MS, type SelfServiceAllowance } from "./erasure-self-service";
import { bindSelfServiceVerification } from "./self-service-verification";

const EGGHEAD_SIGN_IN_SUBJECT = "Log in to egghead";
const SUPPRESSED_EMAIL_API_KEY = "email-delivery-suppressed";

type PostmarkEmailProviderOptions = { apiKey: string | undefined; from: string };
type VerificationAuthorization =
  | { kind: "strict" }
  | { kind: "self_service"; allowance: SelfServiceAllowance; secret: string };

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
    const adapter = getCourseBuilderAdapter();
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
  const deliver = async (
    { identifier, url }: Parameters<EmailConfig["sendVerificationRequest"]>[0],
    deferred?: DeferredLoginOnlyStorage,
  ) => {
    if (!isAuthEnabled()) throw new Error("Beta sign-in is disabled");
    const betaAuth = isBetaAuthEnabled();
    const check = isLoginOnlyCanary()
      ? deferred?.isSuppressed
      : betaAuth || authorization.kind === "strict"
        ? runtimeSuppressionCheck("send")
        : async () => false;
    if (!check) throw new Error("Deferred login-only storage is required");
    if (await check(identifier)) return;
    if (!(await hasSignInIdentity(identifier, betaAuth, deferred))) return;
    const { host } = new URL(url);
    const email = PostPurchaseLoginEmail({
      email: identifier,
      host,
      previewText: EGGHEAD_SIGN_IN_SUBJECT,
      siteName: "egghead",
      url,
    });
    const [htmlBody, textBody] = await Promise.all([
      render(email),
      render(email, { plainText: true }),
    ]);
    const deliverEmail = betaAuth || isLoginOnlyCanary() ? sendSignInEmail : sendEmail;
    const result = await deliverEmail(
      { from, to: identifier, subject: EGGHEAD_SIGN_IN_SUBJECT, text: textBody, html: htmlBody },
      { apiKey, isSuppressed: check },
    );
    if (result.status === "suppressed" && !isLoginOnlyCanary())
      console.info(formatMagicSignInLink(url));
  };
  const strictDeliver: EmailConfig["sendVerificationRequest"] = async (request) => {
    if (!isLoginOnlyCanary()) return deliver(request);
    requireConstrainedAuth();
    // Join Auth.js's parallel provider/adapter calls in the current request.
    // Its one after task commits token + binding before rendering or sending.
    deferLoginOnlyDelivery((storage) => deliver(request, storage));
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
