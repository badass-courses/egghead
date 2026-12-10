import type { EmailConfig } from "@auth/core/providers/email";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage, getLoginOnlyAuthStorage } from "../server/beta-auth-storage";
import { LOGIN_ONLY_TOKEN_MAX_AGE_SECONDS } from "../server/login-only-token";
import { isLoginOnlyCanary, requireConstrainedAuth } from "./login-only-canary";
import { isLoginOnlySuppressed } from "../server/login-only-suppression";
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

async function hasSignInIdentity(identifier: string, betaAuth: boolean) {
  if (isLoginOnlyCanary()) {
    return Boolean(await getLoginOnlyAuthStorage().getUserByEmail?.(identifier));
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
  const deliver: EmailConfig["sendVerificationRequest"] = async ({ identifier, url }) => {
    if (!isAuthEnabled()) throw new Error("Beta sign-in is disabled");
    const betaAuth = isBetaAuthEnabled();
    const check = isLoginOnlyCanary()
      ? isLoginOnlySuppressed
      : betaAuth || authorization.kind === "strict"
        ? runtimeSuppressionCheck("send")
        : async () => false;
    if (await check(identifier)) return;
    if (!(await hasSignInIdentity(identifier, betaAuth))) return;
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
    try {
      await deliver(request);
    } catch {
      // Generic acknowledgment is not a delivered-mail receipt. Operators must
      // hold the flip on this fixed signal; never attach provider/private data.
      console.error("[auth] Login-only email delivery failed");
    }
  };
  return PostmarkProvider({
    apiKey: apiKey ?? SUPPRESSED_EMAIL_API_KEY,
    from,
    ...(isBetaAuthEnabled() || isLoginOnlyCanary()
      ? { normalizeIdentifier: normalizeBetaAuthEmail }
      : {}),
    ...(isLoginOnlyCanary()
      ? { maxAge: LOGIN_ONLY_TOKEN_MAX_AGE_SECONDS }
      : authorization.kind === "self_service"
        ? { maxAge: SELF_SIGN_IN_ALLOWANCE_MS / 1000 }
        : {}),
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
