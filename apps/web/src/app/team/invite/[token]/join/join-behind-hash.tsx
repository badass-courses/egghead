"use client";

import type { ReactNode } from "react";
import { linkCodeIn, parseSignInLinkSecret } from "../../../../../signup/link-code";
import { TEAM_OWNER_SEES } from "../../../../../subscriptions/team-owner-sees";
import { CheckingLink, useLinkHash } from "../../../../link-hash";

export function JoinButton({
  invite,
  secret,
}: {
  readonly invite: string;
  readonly secret: string;
}) {
  return (
    <form action="/team/invite/join" className="grid gap-4" method="post">
      <p className="text-pretty text-sm font-semibold text-muted-foreground">{TEAM_OWNER_SEES}</p>
      <input name="t" type="hidden" value={secret} />
      <input name="invite" type="hidden" value={invite} />
      <button
        className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
        type="submit"
      >
        Join your team
      </button>
    </form>
  );
}

type Props = {
  readonly invite: string;
  /** What to show when there is no link in the address. */
  readonly over: ReactNode;
};

/** `hash` is null until the script runs. */
export function JoinFrom({ hash, invite, over }: Props & { readonly hash: string | null }) {
  if (hash === null) return <CheckingLink label="Checking your invitation" />;
  const secret = parseSignInLinkSecret(linkCodeIn(hash));
  return secret ? <JoinButton invite={invite} secret={secret} /> : over;
}

/** The button for a link whose code is behind the `#`. */
export function JoinBehindHash(props: Props) {
  return <JoinFrom {...props} hash={useLinkHash()} />;
}
