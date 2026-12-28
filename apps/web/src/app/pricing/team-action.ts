import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentUser } from "../../coursebuilder/current-user";
import { getSiteUrl } from "../../coursebuilder/stripe-provider";
import {
  acceptSignupStart,
  deferSignupStart,
  SIGNUP_CHECK_EMAIL_PATH,
} from "../../signup/native-signup-defer";
import {
  nativeSignupStartAvailable,
  runtimeSignupStartDeps,
} from "../../signup/native-signup-runtime";
import { membershipCheckoutOrigin } from "../../subscriptions/configuration";
import { openTeamCheckout } from "../../subscriptions/team-checkout";
import { TEAM_PRICING, teamPricing, teamSignIn } from "../../subscriptions/team-pricing";
import { submittedTeamReview, teamCountry, teamEntryReady } from "../../subscriptions/team-review";

// Internal dispatcher for the three server actions. The action, never a
// submitted buyer identifier, selects the proof required at this step.
export async function teamAction(
  form: FormData,
  step: "signed" | "email" | "guest",
): Promise<never> {
  if (!teamEntryReady()) redirect(TEAM_PRICING);
  const request = await headers();
  if (`https://${request.get("host")}` !== process.env["NEXT_PUBLIC_APP_URL"])
    redirect("/checkout/support");
  const requestOrigin = request.get("origin");
  try {
    membershipCheckoutOrigin(process.env["NEXT_PUBLIC_APP_URL"], requestOrigin, "production");
  } catch {
    redirect("/checkout/support");
  }
  const review = submittedTeamReview(form, teamCountry(request), step);
  if (!review) redirect(TEAM_PRICING + "&error=invalid-seats");
  const { selection, quote } = review;
  const pricing = teamPricing(selection);
  if (!quote) redirect(pricing + "&error=changed");
  if (step !== "signed" && !nativeSignupStartAvailable(process.env))
    redirect(teamSignIn(selection));
  const user = await getCurrentUser();
  if (step === "signed" && !user?.id) redirect(teamSignIn(selection));
  if (step !== "signed" && user?.id) redirect(pricing);
  if (step === "email") {
    const accepted = acceptSignupStart(form);
    if (!accepted.ok) redirect(pricing + "&error=" + accepted.error);
    await deferSignupStart(
      {
        emailNormalized: accepted.emailNormalized,
        press: accepted.press,
        plan: selection.interval,
        team: selection,
        origin: getSiteUrl(),
      },
      runtimeSignupStartDeps,
    );
    redirect(SIGNUP_CHECK_EMAIL_PATH);
  }
  const token = form.get("t");
  const buyer =
    step === "signed" && user?.id && user.email
      ? { user: { id: user.id, email: user.email } }
      : step === "guest" && typeof token === "string"
        ? { linkToken: token }
        : null;
  if (!buyer) redirect("/checkout/support");
  let destination: string;
  try {
    destination = await openTeamCheckout({ buyer, quote, requestOrigin });
  } catch {
    console.error("Team checkout needs review");
    redirect("/checkout/support");
  }
  redirect(destination);
}
