import { PendingAction } from "../../../../loading-states";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { parseSignInLinkSecret } from "../../../../../signup/signin-link";
import { teamInviteSignInAvailable } from "../../../../../subscriptions/team-invite-link";

// The link's secret rides in ?t=, so no request from this page may carry the
// path or query onward (next.config.ts also sends the header). strict-origin,
// not no-referrer: the join POST must carry a real Origin (PR 225 r2 F1).
export const metadata: Metadata = {
  title: "Join your team | egghead",
  robots: { index: false, follow: false },
  referrer: "strict-origin",
};

type Props = {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** The button, or the expired note, from the link in the URL: request data,
 * so it renders under Suspense.
 */
async function JoinTeamAction({ params, searchParams }: Props) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  // Off means no button: a rollback leaves no working join page behind. The
  // expired note rather than a 404: under this Suspense boundary that would be a
  // soft 200 (test/routing/not-found-guards.test.ts).
  const secret = teamInviteSignInAvailable() ? parseSignInLinkSecret(query["t"]) : null;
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
        <Suspense fallback={<PendingAction label="Checking your invitation" />}>
          <JoinTeamAction {...props} />
        </Suspense>
      </section>
    </Container>
  );
}
