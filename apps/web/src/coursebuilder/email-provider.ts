import type { EmailConfig } from "@auth/core/providers/email";
import { normalizeRequestedEmailIdentifier } from "@egghead/core/erasure-identity";
import type { SuppressionCheck } from "@egghead/core/erasure-suppression";
import { PostPurchaseLoginEmail } from "@coursebuilder/email-templates/emails/post-purchase-login";
import { render } from "@react-email/components";
import PostmarkProvider from "next-auth/providers/postmark";

import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { getSignInCourseBuilderAdapter } from "../db/adapter";
import { getBetaAuthStorage } from "../server/beta-auth-storage";
import { normalizeBetaAuthEmail } from "./beta-auth-email-identity";
import { isAuthEnabled, isBetaAuthEnabled } from "./auth-capability";
import { formatMagicSignInLink, sendSignInEmail } from "./email-delivery";
import { SELF_SIGN_IN_ALLOWANCE_MS, type SelfServiceAllowance } from "./erasure-self-service";
import { bindSelfServiceVerification } from "./self-service-verification";

const EGGHEAD_SIGN_IN_SUBJECT = "Log in to egghead";
const SUPPRESSED_EMAIL_API_KEY = "email-delivery-suppressed";

type PostmarkEmailProviderOptions = { apiKey: string | undefined; from: string };
type VerificationAuthorization =
  | { kind: "strict" }
  | { kind: "self_service"; allowance: SelfServiceAllowance; secret: string };

async function hasSignInIdentity(identifier: string, betaAuth: boolean, check: SuppressionCheck) {
  if (!betaAuth) {
    const adapter = getSignInCourseBuilderAdapter();
    const existing = await adapter.getUserByEmail?.(identifier);
    const user =
      existing ??
      (process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] &&
      process.env["CREATE_USER_ON_LOGIN"] !== "false"
        ? (await adapter.findOrCreateUser(identifier)).user
        : null);
    return Boolean(user && !(await check(user.email)));
  }
  const adapter = getBetaAuthStorage();
  if (!adapter.getUserByEmail) throw new Error("Auth identity storage is unavailable");
  const user = await adapter.getUserByEmail(identifier);
  return Boolean(user?.email && !(await check(user.email)));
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
    const check =
      betaAuth || authorization.kind === "strict"
        ? runtimeSuppressionCheck(betaAuth ? "marketing" : "send")
        : async () => false;
    if (await check(identifier)) return;
    if (!(await hasSignInIdentity(identifier, betaAuth, check))) return;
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
    // Requested links alone use the transactional seam, including the existing
    // nonce-bound own-form allowance. Generic sends never inherit that allowance.
    const result = await sendSignInEmail(
      { from, to: identifier, subject: EGGHEAD_SIGN_IN_SUBJECT, text: textBody, html: htmlBody },
      { apiKey, isSuppressed: check },
    );
    if (result.status === "suppressed") console.info(await formatMagicSignInLink(url));
  };
  return PostmarkProvider({
    apiKey: apiKey ?? SUPPRESSED_EMAIL_API_KEY,
    from,
    // Preserve the Rails identity before Auth.js's contextual JS lowercasing,
    // including the degraded existing-user path outside beta.
    normalizeIdentifier: isBetaAuthEnabled()
      ? normalizeBetaAuthEmail
      : normalizeRequestedEmailIdentifier,
    ...(authorization.kind === "self_service" ? { maxAge: SELF_SIGN_IN_ALLOWANCE_MS / 1000 } : {}),
    sendVerificationRequest:
      authorization.kind === "strict"
        ? deliver
        : bindSelfServiceVerification({
            allowance: authorization.allowance,
            secret: authorization.secret,
            deliver,
          }),
  });
}
