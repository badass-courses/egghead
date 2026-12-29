import type { Metadata } from "next";
import { Container } from "@egghead/ui/container";
import Link from "next/link";
import { redirect } from "next/navigation";
import { isEggheadFreeMode } from "../../free-mode";
import { SectionHeader } from "@egghead/ui/structure";

export const metadata: Metadata = {
  title: "Check your email | egghead",
  description: "How to find your egghead sign-in link.",
  robots: { index: false, follow: false },
};

/** The same page for every address: never say whether one has an account. */
export default function CheckYourEmailPage() {
  if (isEggheadFreeMode()) redirect("/");
  return (
    <Container as="main" size="narrow">
      <SectionHeader
        description="If we have an account for that address, a sign-in link is on its way. It works once."
        eyebrow="One more step"
        title="Check your email"
      />
      <div className="grid max-w-md gap-4 text-muted-foreground">
        <p>
          It can take a minute. If nothing arrives, check your spam folder, then try any other
          address you’ve used with egghead, such as the one on your GitHub account.
        </p>
        <p>
          Still nothing? Email{" "}
          <a className="underline" href="mailto:support@egghead.io">
            support@egghead.io
          </a>{" "}
          and we’ll look for your account.
        </p>
        <p>
          Only ever had a free account? Most of those didn’t move to the new egghead. Free lessons
          play without signing in, and a membership opens all the others:{" "}
          <Link className="underline" href="/pricing">
            see the plans
          </Link>
          .
        </p>
      </div>
    </Container>
  );
}
