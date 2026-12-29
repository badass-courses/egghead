import { connection } from "next/server";

import { isReadOnlyBeta } from "../../../runtime";
import {
  claimAnonymousLessonCompletions,
  hasLessonsToSaveFor,
} from "../../../progress/anonymous-lesson-progress";
import { getCurrentUser, getCurrentUserWithAccess } from "../../../coursebuilder/current-user";
import { watchSessionRead } from "../../../coursebuilder/session-read";
import { navAccountResponse, navAccountState } from "../../../coursebuilder/nav-account";

// Per-request on purpose: connection() keeps this handler out of the build's
// prerender even if the session read stops touching request data. The build
// output must list /api/nav-account as dynamic (ƒ); the HTTP smoke checks the
// signed-out and signed-in shapes.
// Signed out is a normal 200 with the anonymous shape, not a 401. A session that
// can't be read is neither: a 503, so the nav keeps what it last knew.
export async function GET() {
  await connection();
  const { value: account, failed } = await watchSessionRead(getCurrentUserWithAccess);
  if (!account && failed)
    return new Response(null, { status: 503, headers: { "cache-control": "private, no-store" } });
  const response = navAccountResponse(navAccountState(account));
  if (account && !isReadOnlyBeta() && (await hasLessonsToSaveFor(account.userId))) {
    response.headers.set("X-Egghead-Claim-Lessons", "1");
  }
  return response;
}

// Sign-in may return to any page. Keep the account read side-effect free and
// recheck the session on both the binding request and the database write.
export async function POST(request: Request) {
  if (
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    request.headers.get("X-Egghead-Claim-Lessons") !== "1" ||
    isReadOnlyBeta()
  ) {
    return new Response(null, { status: 403 });
  }
  const user = await getCurrentUser();
  if (!user?.id) return new Response(null, { status: 401 });
  const { callAgain } = await claimAnonymousLessonCompletions(user.id);
  return new Response(null, { status: callAgain ? 202 : 204 });
}
