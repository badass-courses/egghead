import { Container } from "@egghead/ui/container";

export const metadata = { title: "Thanks | egghead" };

/** Where a paid guest lands. The account is created by the signed webhook,
 * not this page, so it promises only the email that follows fulfilment.
 */
export default function SignupThanksPage() {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-3 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Thanks for joining</h1>
        <p className="font-semibold text-muted-foreground">
          We&rsquo;re setting up your membership. We&rsquo;ll email you a sign-in link as soon as
          it&rsquo;s ready.
        </p>
      </section>
    </Container>
  );
}
