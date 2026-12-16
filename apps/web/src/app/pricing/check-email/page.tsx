import { Container } from "@egghead/ui/container";

export const metadata = { title: "Check your email | egghead" };

/** The one response every native signup start gets, whatever happens next. */
export default function CheckEmailPage() {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-3 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Check your email</h1>
        <p className="font-semibold text-muted-foreground">
          We&rsquo;ve emailed you a link to continue. It may take a minute to arrive.
        </p>
      </section>
    </Container>
  );
}
