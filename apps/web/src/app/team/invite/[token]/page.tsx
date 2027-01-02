import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Button } from "@egghead/ui/button";
import { Container } from "@egghead/ui/container";

import { getCurrentUser } from "../../../../coursebuilder/current-user";
import { teamWritesAllowed } from "../../../../subscriptions/write-policy";
import { getTeamInviteDetails, getTeamMembershipForUser } from "../../../../subscriptions/team";
import {
  isRailsTeamInviteToken,
  teamInviteMatchesEmail,
  verifyTeamInviteToken,
} from "../../../../subscriptions/team-invite-token";
import {
  emailScopedInvite,
  teamInviteSignInAvailable,
} from "../../../../subscriptions/team-invite-link";
import { TEAM_OWNER_SEES } from "../../../../subscriptions/team-owner-sees";
import { NavAccountFollows } from "../../../nav-account-follows";
import { acceptTeamInvite, requestTeamInviteSignIn } from "../../actions";

// Server Actions inherit their page duration, including after() work.
export const maxDuration = 300;

export const metadata: Metadata = {
  title: "Team invitation | egghead",
  description: "Accept an invitation to an egghead team membership.",
  robots: { index: false, follow: false },
};

type InviteSearchParams = {
  error?: string | string[];
  status?: string | string[];
};

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function invitePath(token: string) {
  return `/team/invite/${encodeURIComponent(token)}`;
}

function TeamOwnerContact({ email, name }: { email: string | null; name: string | null }) {
  if (!email && !name) return null;

  return (
    <div className="rounded-2xl border border-border-strong bg-well px-5 py-4 text-left shadow-well">
      <p className="text-xs font-black uppercase tracking-wide text-muted-foreground">Team owner</p>
      {name?.trim() ? <p className="mt-1 font-extrabold">{name.trim()}</p> : null}
      {email ? (
        <a
          className="mt-0.5 block break-words text-sm font-semibold text-muted-foreground underline decoration-border-strong underline-offset-4 hover:text-foreground"
          href={`mailto:${email}`}
        >
          {email}
        </a>
      ) : null}
    </div>
  );
}

function InviteMessage({
  children = null,
  description,
  ownerEmail = null,
  ownerName = null,
  title,
}: {
  children?: React.ReactNode;
  description: string;
  ownerEmail?: string | null;
  ownerName?: string | null;
  title: string;
}) {
  return (
    <Container
      as="main"
      className="content-center gap-y-0 py-[clamp(2.5rem,8vh,6rem)]"
      size="narrow"
    >
      <section className="mx-auto grid w-full max-w-[34rem] gap-6 rounded-[1.75rem] border border-border-strong bg-surface-grad p-6 text-center shadow-card-deep sm:p-9">
        <div className="mx-auto grid size-16 place-items-center rounded-2xl bg-well text-3xl shadow-well">
          <span aria-hidden>✓</span>
        </div>
        <div>
          <p className="text-sm font-extrabold text-muted-foreground">Team invitation</p>
          <h1 className="mt-2 text-balance text-4xl font-black tracking-tight">{title}</h1>
          <p className="mt-3 text-pretty font-semibold text-muted-foreground">{description}</p>
        </div>
        <TeamOwnerContact email={ownerEmail} name={ownerName} />
        {children}
      </section>
    </Container>
  );
}

// A Rails-issued link (egghead's old team system). The seat lives in a
// Rails-owned team, so it can't be accepted here. Its admin can't add anybody on
// this site either, so the page only sends people to Support.
function RailsInviteMessage() {
  return (
    <InviteMessage
      description="This invite link is from egghead's old team system and no longer works. Email us from the address you want to use and tell us which team you're joining. We'll check with your team's admin and add you."
      title="Let's get you on your team"
    >
      <a
        className="font-extrabold underline decoration-border-strong underline-offset-4"
        href="mailto:support@egghead.io?subject=Team%20invite"
      >
        support@egghead.io
      </a>
    </InviteMessage>
  );
}

export default function TeamInvitePage(props: {
  params: Promise<{ token: string }>;
  searchParams: Promise<InviteSearchParams>;
}) {
  return (
    <Suspense
      fallback={
        <InviteMessage
          description="Checking the invitation details."
          title="Loading your invitation"
        />
      }
    >
      <TeamInviteContent {...props} />
    </Suspense>
  );
}

function InviteUnavailable() {
  return (
    <InviteMessage
      description="Reach out to the team owner for a new invitation."
      title="This invite is no longer available"
    />
  );
}

async function TeamInviteContent({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<InviteSearchParams>;
}) {
  const { token } = await params;
  // Before any session or database read: a Rails link needs neither.
  if (isRailsTeamInviteToken(token)) return <RailsInviteMessage />;

  const [resolvedSearchParams, currentUser] = await Promise.all([searchParams, getCurrentUser()]);
  const payload = verifyTeamInviteToken(token);
  if (!payload) notFound();

  const [inviteDetails, currentMembership] = await Promise.all([
    getTeamInviteDetails(payload.subscriptionId),
    currentUser?.id ? getTeamMembershipForUser(currentUser.id) : null,
  ]);
  const status = firstParam(resolvedSearchParams.status);
  const error = firstParam(resolvedSearchParams.error);

  // The one answer to every accepted link request, whoever the address is.
  // Only while invitee links work, so turning them off leaves nothing behind.
  if (status === "check-email" && !currentUser?.id && teamInviteSignInAvailable()) {
    return (
      <InviteMessage
        description="If this invitation is still open, we sent a link to the email address it was sent to. The link works once and expires in 24 hours. Nothing there? Check spam, or ask the team owner to invite you again."
        title="Check your email"
      />
    );
  }
  const alreadyClaimed = currentMembership?.subscriptionId === payload.subscriptionId;

  // An invitation from before the team's last change of members or link.
  if (inviteDetails && !alreadyClaimed && inviteDetails.inviteKey !== payload.key)
    return <InviteUnavailable />;

  // The address may still say paused or claimed from an earlier try. Only the team's state now
  // counts, so that trying again later works.
  if (inviteDetails?.inviteState === "paused" && !alreadyClaimed) {
    return (
      <InviteMessage
        description="This team's seats are paused until the team owner sorts out billing or chooses who keeps a seat. Try this invitation again once the team is active. If it no longer works, the team owner can send you a new one."
        ownerEmail={inviteDetails?.ownerEmail ?? null}
        ownerName={inviteDetails?.ownerName ?? null}
        title="This team is paused"
      />
    );
  }

  if (inviteDetails?.inviteState === "full" || alreadyClaimed) {
    return (
      <InviteMessage
        description="This team seat has already been claimed. Reach out to the team owner for a new invitation."
        ownerEmail={inviteDetails?.ownerEmail ?? null}
        ownerName={inviteDetails?.ownerName ?? null}
        title="This invite was claimed"
      />
    );
  }

  if (!inviteDetails || inviteDetails.inviteState === "closed" || error === "unavailable") {
    return <InviteUnavailable />;
  }

  const emailMatches = !currentUser?.id || teamInviteMatchesEmail(payload, currentUser.email ?? "");
  // A copy-link invite names no address, so only an existing account can take it.
  const offerLink =
    !currentUser?.id && emailScopedInvite(payload) !== null && teamInviteSignInAvailable();
  const callbackParams = new URLSearchParams({ callbackUrl: invitePath(token) });
  // The same gate the accept action enforces.
  const writesAllowed = teamWritesAllowed();

  return (
    <Container
      as="main"
      className="content-center gap-y-0 py-[clamp(2.5rem,8vh,6rem)]"
      size="narrow"
    >
      <section className="mx-auto grid w-full max-w-[34rem] gap-7 rounded-[1.75rem] border border-border-strong bg-surface-grad p-6 shadow-card-deep sm:p-9">
        <header className="grid gap-3 text-center">
          <p className="text-sm font-extrabold text-muted-foreground">Team invitation</p>
          <h1 className="text-balance text-4xl font-black tracking-tight">
            You’re invited to join an egghead team
          </h1>
          <p className="text-pretty font-semibold text-muted-foreground">
            Accept a seat on {inviteDetails.productName} and start learning with your team.
          </p>
        </header>

        <TeamOwnerContact email={inviteDetails.ownerEmail} name={inviteDetails.ownerName} />

        {!emailMatches || error === "email-mismatch" ? (
          <p
            className="rounded-xl border border-rust bg-rust/10 px-4 py-3 text-sm font-extrabold text-rust"
            role="alert"
          >
            Sign in with the email address that received this invitation.
          </p>
        ) : null}

        {error === "busy" ? (
          <p
            className="rounded-xl border border-rust bg-rust/10 px-4 py-3 text-sm font-extrabold text-rust"
            role="alert"
          >
            We couldn’t send a link just now. Try again in a moment.
          </p>
        ) : null}
        {error === "email-invite-only" ? (
          <p
            className="rounded-xl border border-rust bg-rust/10 px-4 py-3 text-sm font-extrabold text-rust"
            role="alert"
          >
            This invite link isn’t tied to an email address. Sign in with your egghead account, or
            ask the team owner to invite your email address.
          </p>
        ) : null}

        {currentUser?.id !== inviteDetails.ownerId ? (
          <p className="text-pretty text-center text-sm font-semibold text-muted-foreground">
            {TEAM_OWNER_SEES}
          </p>
        ) : null}

        {offerLink ? (
          <div className="grid gap-3">
            <form action={requestTeamInviteSignIn} className="grid gap-3">
              <input name="token" type="hidden" value={token} />
              <Button className="w-full" type="submit">
                Email me a link to join
              </Button>
            </form>
            <p className="text-center text-sm font-semibold text-muted-foreground">
              We’ll send it to the address this invitation went to. Already have an egghead account?{" "}
              <Link
                className="underline decoration-border-strong underline-offset-4"
                href={`/login?${callbackParams.toString()}`}
              >
                Sign in
              </Link>
            </p>
          </div>
        ) : currentUser?.id ? (
          <form action={acceptTeamInvite} className="grid gap-3">
            <NavAccountFollows />
            <input name="token" type="hidden" value={token} />
            <Button className="w-full" disabled={!writesAllowed || !emailMatches} type="submit">
              Accept team invitation
            </Button>
          </form>
        ) : (
          <div className="grid gap-3">
            <Link
              className="press inline-flex items-center justify-center rounded-xl border border-yolk-shadow/40 bg-yolk-grad px-7 pt-[15px] pb-[13px] font-extrabold text-yolk-foreground shadow-btn hover:shadow-btn-hover"
              href={`/login?${callbackParams.toString()}`}
            >
              Sign in to accept
            </Link>
            {payload.email === undefined ? (
              <p className="text-pretty text-center text-sm font-semibold text-muted-foreground">
                You need an egghead account to use this link.
                {teamInviteSignInAvailable()
                  ? " No account yet? Ask the team owner to invite your email address."
                  : null}
              </p>
            ) : null}
          </div>
        )}

        {!writesAllowed ? (
          <p className="text-center text-xs font-bold text-muted-foreground">
            Team invitations are unavailable in this environment.
          </p>
        ) : null}
      </section>
    </Container>
  );
}
