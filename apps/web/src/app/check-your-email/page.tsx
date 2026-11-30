import { Container } from "@egghead/ui/container";
import Link from "next/link";
import { isEggheadFreeMode } from "../../free-mode";
import { SectionHeader } from "@egghead/ui/structure";

export default function CheckYourEmailPage() {
  if (isEggheadFreeMode()) {
    return (
      <Container as="main" size="narrow">
        <p>egghead is free to watch. Accounts are paused; no sign-in needed.</p>
        <p>
          Need to cancel, get a refund, or ask about your old progress? Email{" "}
          <a className="underline" href="mailto:support@egghead.io">
            support@egghead.io
          </a>
          .
        </p>
        <Link href="/">Home</Link>
      </Container>
    );
  }
  return (
    <Container as="main" size="narrow">
      <SectionHeader
        description="Use the link in the email to finish signing in. The link can only be used once."
        eyebrow="One more step"
        title="Check your email"
      />
      <p className="max-w-md text-muted-foreground">
        It may take a minute to arrive. If you don&apos;t see it, check your spam folder or return
        to the sign-in page and request another link.
      </p>
    </Container>
  );
}
