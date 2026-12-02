import { isSignInSuppressed } from "@/coursebuilder/erasure-suppression";
import { env } from "@/env.mjs";
import EmailProvider from "next-auth/providers/nodemailer";

const smtpProvider = EmailProvider({
  from: env.NEXT_PUBLIC_SUPPORT_EMAIL,
  server: {
    host: env.EMAIL_SERVER_HOST,
    port: Number(env.EMAIL_SERVER_PORT),
    auth: {
      user: env.POSTMARK_KEY,
      pass: env.POSTMARK_KEY,
    },
  },
});

export const emailProvider = {
  ...smtpProvider,
  async sendVerificationRequest(
    params: Parameters<typeof smtpProvider.sendVerificationRequest>[0],
  ) {
    if (await isSignInSuppressed(params.identifier)) return;
    return smtpProvider.sendVerificationRequest(params);
  },
};
