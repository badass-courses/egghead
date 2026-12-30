import { PendingAction } from "../../loading-states";
import Link from "next/link";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import {
  parseSealedAddress,
  parseSignInLinkSecret,
  signInLinkNext,
} from "../../../signup/signin-link";

export const metadata = {
  title: "Sign in | egghead",
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The button, or the expired note, from the link in the URL: request data,
 * so it renders under Suspense (Cache Components; PR 172 beta build).
 */
async function SignInLinkAction({ searchParams }: Props) {
  const query = await searchParams;
  const old = parseSealedAddress(query["a"]);
  const secret = parseSignInLinkSecret(query["t"]);
  return old || secret ? (
    <form action="/signin/link/continue" method="post">
      {old ? (
        <input name="a" type="hidden" value={old} />
      ) : (
        <input name="t" type="hidden" value={secret ?? ""} />
      )}
      <input name="next" type="hidden" value={signInLinkNext(query["next"])} />
      <button
        className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
        type="submit"
      >
        Sign in
      </button>
    </form>
  ) : (
    <>
      <p className="font-semibold text-muted-foreground">
        This link has expired or was already used.
      </p>
      <Link className="underline" href="/login">
        Sign in another way
      </Link>
    </>
  );
}

/**
 * The page a native-signup sign-in email opens. A GET never reads or burns the
 * link, so mail scanners and previews cannot use it up; only the button does.
 */
export default function SignInLinkPage({ searchParams }: Props) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Sign in to egghead</h1>
        <Suspense fallback={<PendingAction label="Checking your sign-in link" />}>
          <SignInLinkAction searchParams={searchParams} />
        </Suspense>
      </section>
    </Container>
  );
}
