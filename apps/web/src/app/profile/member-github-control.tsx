"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@egghead/ui/button";

import type { MemberGithubState } from "../../profile/github-disconnect";
import { disconnectGithubAccount, type GithubDisconnectActionResult } from "./actions";

type MemberGithubControlProps = {
  state: MemberGithubState;
  githubSignInOn: boolean;
  emailSignInAvailable: boolean;
};

const LABELS = {
  connected: "Connected",
  "not-connected": "Not connected",
  disconnected: "Disconnected",
} satisfies Record<MemberGithubState, string>;

const SUPPORT = (
  <a className="underline underline-offset-4" href="mailto:support@egghead.io">
    support@egghead.io
  </a>
);

function MemberGithubNote({
  state,
  githubSignInOn,
  emailSignInAvailable,
}: MemberGithubControlProps) {
  if (state === "disconnected")
    return (
      <>
        <p>
          GitHub is disconnected.
          {emailSignInAvailable ? " You can sign in with an email link." : null}
        </p>
        <p className="mt-1">
          Want to use GitHub again? Email {SUPPORT} from your egghead email address and tell us your
          GitHub username.
        </p>
      </>
    );
  if (!githubSignInOn && (state === "not-connected" || !emailSignInAvailable))
    return <p>Signing in with GitHub isn’t available right now.</p>;
  if (!emailSignInAvailable)
    return <p>GitHub is your only way to sign in right now, so you can’t disconnect it yet.</p>;
  return (
    <>
      {state === "not-connected" ? (
        <p className="mb-1">
          GitHub can still sign you in if your GitHub account uses your egghead email address.
        </p>
      ) : null}
      <p>
        {state === "connected" ? "Disconnecting" : "Turning it off"} stops GitHub sign-in and signs
        you out everywhere else. You can still sign in with an email link. To turn GitHub back on,
        you’ll need to email {SUPPORT}.
      </p>
    </>
  );
}

const FAILED = "GitHub could not be disconnected. Try again.";
const PROBLEMS: Partial<Record<GithubDisconnectActionResult["status"], string>> = {
  "last-sign-in-method":
    "GitHub is your only way to sign in right now, so you can’t disconnect it yet.",
  unauthorized: "Your session expired. Sign in again before changing connected accounts.",
};

/** The GitHub panel while only existing members sign in: there is nothing to
 * connect, and disconnecting turns GitHub sign-in off for good.
 */
export function MemberGithubControl(props: MemberGithubControlProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<GithubDisconnectActionResult | null>(null);
  const state = result?.status === "disconnected" ? "disconnected" : props.state;
  const problem =
    result && result.status !== "disconnected" ? (PROBLEMS[result.status] ?? FAILED) : undefined;
  const canDisconnect =
    state === "connected" || (state === "not-connected" && props.githubSignInOn);

  function disconnect() {
    setResult(null);
    startTransition(async () => {
      try {
        const answer = await disconnectGithubAccount();
        setResult(answer);
        if (answer.status === "disconnected") router.refresh();
      } catch {
        setResult({ status: "error" });
      }
    });
  }

  return (
    <div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border-strong bg-well p-4 shadow-well">
        <div>
          <p className="font-extrabold">GitHub</p>
          <output
            className={
              state === "connected"
                ? "mt-1 block text-xs font-bold text-sage-foreground"
                : "mt-1 block text-xs font-bold text-muted-foreground"
            }
          >
            {LABELS[state]}
          </output>
        </div>
        {canDisconnect ? (
          <Button
            aria-describedby="github-connection-note"
            disabled={!props.emailSignInAvailable || isPending}
            onClick={disconnect}
            size="sm"
            variant="ghost"
          >
            {isPending ? "Working…" : state === "connected" ? "Disconnect" : "Turn off"}
          </Button>
        ) : null}
      </div>
      <div className="mt-3 min-h-10 text-xs text-muted-foreground" id="github-connection-note">
        {problem ? (
          <div className="font-extrabold text-rust" role="alert">
            {problem}
          </div>
        ) : (
          <MemberGithubNote {...props} state={state} />
        )}
      </div>
    </div>
  );
}
