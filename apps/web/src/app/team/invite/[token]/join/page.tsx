import Link from "next/link";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { parseSignInLinkSecret } from "../../../../../signup/signin-link";

export const metadata = { title: "Join your team | egghead" };

type Props = {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** The button, or the expired note, from the link in the URL: request data,
 * so it renders under Suspense.
 */
async function JoinTeamAction({ params, searchParams }: Props) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  const secret = parseSignInLinkSecret(query["t"]);
  return secret ? (
    <form action="/team/invite/join" method="post">
      <input name="t" type="hidden" value={secret} />
      <input name="invite" type="hidden" value={token} />
      <button
        className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
        type="submit"
      >
        Join your team
      </button>
    </form>
  ) : (
    <>
      <p className="font-semibold text-muted-foreground">
        This link has expired or was already used.
      </p>
      <Link className="underline" href={`/team/invite/${encodeURIComponent(token)}`}>
        Back to your invitation
      </Link>
    </>
  );
}

/**
 * The page an invitee's join email opens. A GET never reads or burns the link,
 * so mail scanners and previews cannot use it up; only the button does.
 */
export default function JoinTeamPage(props: Props) {
  return (
    <Container as="main" className="content-center py-[clamp(2.5rem,8vh,6rem)]" size="narrow">
      <section className="mx-auto grid w-full max-w-[32rem] gap-4 text-center">
        <h1 className="text-balance text-3xl font-black tracking-tight">Join your egghead team</h1>
        <Suspense fallback={<p className="font-semibold text-muted-foreground">Loading…</p>}>
          <JoinTeamAction {...props} />
        </Suspense>
      </section>
    </Container>
  );
}
