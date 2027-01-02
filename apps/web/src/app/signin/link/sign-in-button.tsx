import Link from "next/link";
import { OPEN_NEWEST_LINK } from "../../../signup/open-newest-link";

export function LinkHeading({ children }: { readonly children: string }) {
  return <h1 className="text-balance text-3xl font-black tracking-tight">{children}</h1>;
}

/** Nobody is signed in yet. It has to look different from the login page: people take that
 * for "opening the link was enough". */
export const ONE_MORE_STEP = "One more step";

/** Instead of the button, when the address has no link in it. */
export function NoLink() {
  return (
    <>
      <LinkHeading>Open the link in your email</LinkHeading>
      <p className="font-semibold text-muted-foreground">{OPEN_NEWEST_LINK}</p>
      <Link className="underline" href="/login">
        Sign in another way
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
      <p className="font-semibold text-muted-foreground">Press the button and you’re signed in.</p>
      <form action="/signin/link/continue" method="post">
        <input name={name} type="hidden" value={value} />
        <input name="next" type="hidden" value={next} />
        <button
          className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
          type="submit"
        >
          Finish signing in
        </button>
      </form>
    </>
  );
}
