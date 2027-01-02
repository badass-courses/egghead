import { Button } from "@egghead/ui/button";
import Link from "next/link";

export function LinkHeading({ children }: { readonly children: string }) {
  return <h1 className="text-balance text-3xl font-black tracking-tight">{children}</h1>;
}

/** Nobody is signed in yet. It has to look different from the login page: people take that
 * for "opening the link was enough". */
export const ONE_MORE_STEP = "One more step";

/** Instead of the button, when the address has no link in it, or one we can't read. They may
 * have opened the newest email already, so don't send them back to it. */
export function NoLink() {
  return (
    <>
      <LinkHeading>This link didn’t work</LinkHeading>
      <p className="font-semibold text-muted-foreground">It’s incomplete or no longer valid.</p>
      <Link className="underline" href="/login">
        Get a new link
      </Link>
    </>
  );
}

type EmailedLink = {
  /** Which kind of link `value` is from. */
  readonly name: "t" | "a";
  readonly value: string;
  readonly next: string;
};

/** The one form that uses an emailed link. */
function LinkForm({
  name,
  value,
  next,
  button,
  variant,
}: EmailedLink & { readonly button: string; readonly variant: "yolk" | "ghost" }) {
  return (
    <form action="/signin/link/continue" method="post">
      <input name={name} type="hidden" value={value} />
      <input name="next" type="hidden" value={next} />
      <Button className="w-full" type="submit" variant={variant}>
        {button}
      </Button>
    </form>
  );
}

/** For somebody signed in already. We can't know whose link it is before it's used, and it may
 * be for another account. So this says who is signed in, and the link still works. "Continue"
 * is a plain link: it goes where the emailed one leads, and nothing opens that page before they
 * do. */
function AlreadySignedIn({ email, ...link }: EmailedLink & { readonly email: string }) {
  return (
    <>
      <LinkHeading>You’re already signed in</LinkHeading>
      <p className="font-semibold text-muted-foreground">
        This browser is signed in as{" "}
        <strong className="text-foreground [overflow-wrap:anywhere]">{email}</strong>.
      </p>
      <a
        className="press inline-flex items-center justify-center rounded-xl border border-yolk-shadow/40 bg-yolk-grad px-7 pt-[15px] pb-[13px] font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover"
        href={link.next}
      >
        Continue
      </a>
      <p className="text-muted-foreground">Is this link for another account?</p>
      <LinkForm {...link} button="Sign in with this link" variant="ghost" />
    </>
  );
}

/** The button that uses an emailed link. */
export function SignInButton({
  signedInAs,
  ...link
}: EmailedLink & { readonly signedInAs: string | null }) {
  if (signedInAs !== null) return <AlreadySignedIn {...link} email={signedInAs} />;
  return (
    <>
      <LinkHeading>{ONE_MORE_STEP}</LinkHeading>
      {/* Never the words "you're signed in": that's all some people read before they leave. */}
      <p className="font-semibold text-muted-foreground">
        Opening the link doesn’t sign you in. Press the button to finish.
      </p>
      {/* The header's "Sign in" is yellow too, and leads away from here. */}
      <LinkForm {...link} button="Finish signing in" variant="yolk" />
    </>
  );
}
