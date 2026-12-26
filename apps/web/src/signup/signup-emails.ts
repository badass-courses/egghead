import type { OutboundEmail } from "../coursebuilder/email-delivery";

/** The one transactional email a signed-out start sends. The browser never
 * learns which; none says why it was chosen.
 */
export type SignupLinkEmailKind =
  | "continue_checkout"
  | "sign_in"
  | "rails_checkout"
  | "team_support"
  /** Native signup can't take this address, and no account here has it. */
  | "checkout_help"
  /** Native signup can't take anyone right now. */
  | "checkout_unavailable";
/** A start that meets a paid intent Support is finishing (Sol r2 a3): a plain
 * note with Support's address, and no link or token of any kind.
 */
export type SignupStartEmailKind = SignupLinkEmailKind | "payment_received";
/** An email-scoped team invite's sign-in (team seats slice 4): an existing
 * account gets an ordinary sign-in link back to the invite; a first-time
 * invitee gets a link whose click creates the account and takes the seat. */
export type TeamInviteEmailKind = "team_invite_sign_in" | "team_invite_join";
/** Start emails, the welcome sent once a native signup's seat is saved, and team invite links. */
export type SignupEmailKind = SignupStartEmailKind | "welcome" | TeamInviteEmailKind;

export const SIGNUP_SUPPORT_EMAIL = "support@egghead.io";

/** On the "check your email" page, the same for everyone, before the address. */
export const CHECK_EMAIL_HELP = "Nothing after a few minutes? Email";

const PAYMENT_RECEIVED = {
  subject: "We received your egghead payment",
  lead: "We received your payment for an egghead membership, and Support is setting up your access. You don't need to pay again.",
  contact: `If you have a question, email ${SIGNUP_SUPPORT_EMAIL}.`,
};

const COPY: Record<
  Exclude<SignupEmailKind, "payment_received">,
  { subject: string; lead: string; more?: string; action: string }
> = {
  continue_checkout: {
    subject: "Continue to your egghead membership",
    lead: "Use this link to continue to checkout for your egghead membership. It works once and expires in 24 hours.",
    action: "Continue to checkout",
  },
  sign_in: {
    subject: "Sign in to egghead",
    lead: "Use this link to sign in to egghead and pick up your membership. It works once and expires in 24 hours.",
    action: "Sign in",
  },
  team_support: {
    subject: "Your egghead team plan",
    lead: "Please contact support before starting a team checkout so we can check your membership.",
    action: "Contact support",
  },
  rails_checkout: {
    subject: "Continue to your egghead membership",
    lead: "Use this link to continue to checkout for your egghead membership.",
    action: "Continue to checkout",
  },
  // "For this request" on purpose: an earlier payment can still be on its way.
  checkout_help: {
    subject: "We couldn't open your egghead checkout",
    lead: "We couldn't open checkout for this email address. You haven't been charged for this request.",
    more: `If you've used egghead with another email address, try signing in with that one. If that doesn't work, email ${SIGNUP_SUPPORT_EMAIL} and we'll sort it out.`,
    action: "Sign in",
  },
  checkout_unavailable: {
    subject: "egghead checkout isn't available right now",
    lead: "We can't open checkout right now. You haven't been charged for this request.",
    more: `Please try again in a few hours. If it still doesn't work, email ${SIGNUP_SUPPORT_EMAIL} and we'll sort it out.`,
    action: "Back to pricing",
  },
  team_invite_sign_in: {
    subject: "Join your egghead team",
    lead: "Use this link to sign in to egghead and accept your team seat. It works once and expires in 24 hours.",
    action: "Sign in and join your team",
  },
  team_invite_join: {
    subject: "Join your egghead team",
    lead: "Use this link to join your egghead team. It creates your egghead account with this email address. It works once and expires in 24 hours.",
    action: "Join your team",
  },
  welcome: {
    subject: "Welcome to egghead",
    lead: "Your egghead membership is ready. Use this link to sign in. It works once and expires in 24 hours. After that, sign in from egghead.io with this email address.",
    action: "Sign in to egghead",
  },
};

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export type SignupEmailInput =
  | {
      readonly kind: Exclude<SignupEmailKind, "payment_received">;
      readonly to: string;
      readonly from: string;
      readonly url: string;
    }
  | { readonly kind: "payment_received"; readonly to: string; readonly from: string };

/** Plain transactional mail: no tracking, marketing or lifecycle hooks. */
export function signupEmail(input: SignupEmailInput): OutboundEmail {
  if (input.kind === "payment_received")
    return {
      from: input.from,
      to: input.to,
      subject: PAYMENT_RECEIVED.subject,
      text: `${PAYMENT_RECEIVED.lead}\n\n${PAYMENT_RECEIVED.contact}\n`,
      html: `<p>${escapeHtml(PAYMENT_RECEIVED.lead)}</p><p>${escapeHtml(PAYMENT_RECEIVED.contact)}</p>`,
    };
  const copy = COPY[input.kind];
  const ignore = "If you didn't ask for this, you can ignore this email.";
  const paragraphs = copy.more ? [copy.lead, copy.more] : [copy.lead];
  return {
    from: input.from,
    to: input.to,
    subject: copy.subject,
    text: `${paragraphs.join("\n\n")}\n\n${copy.action}: ${input.url}\n\n${ignore}\n`,
    html:
      paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join("") +
      `<p><a href="${escapeHtml(input.url)}">${escapeHtml(copy.action)}</a></p>` +
      `<p>${escapeHtml(ignore)}</p>`,
  };
}
