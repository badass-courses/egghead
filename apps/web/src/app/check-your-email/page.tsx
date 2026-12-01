import { Container } from "@egghead/ui/container";
import { redirect } from "next/navigation";
import { isEggheadFreeMode } from "../../free-mode";
import { SectionHeader } from "@egghead/ui/structure";

export default function CheckYourEmailPage() {
  if (isEggheadFreeMode()) redirect("/");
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
