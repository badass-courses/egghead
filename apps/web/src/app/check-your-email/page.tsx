import type { Metadata } from "next";
import { Container } from "@egghead/ui/container";
import { redirect } from "next/navigation";
import { isEggheadFreeMode } from "../../free-mode";
import { SectionHeader } from "@egghead/ui/structure";

export const metadata: Metadata = {
  title: "Check your email | egghead",
  description: "How to find your egghead sign-in link.",
  robots: { index: false, follow: false },
};

/** The same page for every address: never say whether one has an account, or had too many
 * emails. A member's own link signs them in when it opens, and every other one opens
 * /signin/link, so this says "if". Each works for 24 hours, and a new one doesn't end the
 * last one. */
export default function CheckYourEmailPage() {
  if (isEggheadFreeMode()) redirect("/");
  return (
    <Container as="main" size="narrow">
      <SectionHeader
        description="If we have an account for that address, a sign-in link is on its way."
        eyebrow="Sign in"
        title="Check your email"
      />
      <div className="grid max-w-md gap-4 text-muted-foreground">
        <p className="font-semibold text-foreground">
          Open the link in our newest sign-in email. If the page says “One more step”, press “Finish
          signing in”.
        </p>
        <p>
          It can take a minute. If no new email comes, an earlier one may still work: each link
          works once, within 24 hours.
        </p>
        <p>
          No email at all? Check your spam folder, then try any other address you’ve used with
          egghead, such as the one on your GitHub account.
        </p>
        <p>
          Still nothing? Email{" "}
          <a className="underline" href="mailto:support@egghead.io">
            support@egghead.io
          </a>{" "}
          and we’ll look for your account.
        </p>
        <p>Free lessons play without signing in.</p>
      </div>
    </Container>
  );
}
