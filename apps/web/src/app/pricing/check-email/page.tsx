import { Container } from "@egghead/ui/container";
import { CHECK_EMAIL_HELP, SIGNUP_SUPPORT_EMAIL } from "../../../signup/signup-emails";

export const metadata = {
  title: "Check your email | egghead",
  robots: { index: false, follow: false },
};

/** The one response every native signup start gets, whatever happens next. It names no
 * waiting time, because no one time is right for everybody. Past the limit on emails no new
 * link is made, so the last one works until it's used or a day old. A new one ends it. */
export default function CheckEmailPage() {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-3 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Check your email</h1>
        <p className="font-semibold text-muted-foreground">
          We&rsquo;ve emailed you a link to continue. It may take a minute to arrive.
        </p>
        <p className="text-sm text-muted-foreground">
          If you&rsquo;ve asked more than once, open the newest email. If no new one comes, the last
          one we sent may still work: its link works once, within 24 hours.
        </p>
        <p className="text-sm text-muted-foreground">
          {CHECK_EMAIL_HELP}{" "}
          <a className="underline" href={`mailto:${SIGNUP_SUPPORT_EMAIL}`}>
            {SIGNUP_SUPPORT_EMAIL}
          </a>
          .
        </p>
      </section>
    </Container>
  );
}
