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

/** The one button that uses an emailed link. `name` says which kind of link `value` is from. */
export function SignInButton({
  name,
  value,
  next,
}: {
  name: "t" | "a";
  value: string;
  next: string;
}) {
  return (
    <>
      <LinkHeading>{ONE_MORE_STEP}</LinkHeading>
      {/* Never the words "you're signed in": that's all some people read before they leave. */}
      <p className="font-semibold text-muted-foreground">
        Opening the link doesn’t sign you in. Press the button to finish.
      </p>
      <form action="/signin/link/continue" method="post">
        <input name={name} type="hidden" value={value} />
        <input name="next" type="hidden" value={next} />
        {/* The header's "Sign in" is yellow too, and leads away from here. */}
        <Button className="w-full" type="submit" variant="yolk">
          Finish signing in
        </Button>
      </form>
    </>
  );
}
