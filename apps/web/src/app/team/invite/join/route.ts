import type { NextRequest } from "next/server";
import { handleTeamInviteJoinPost } from "../../../../subscriptions/team-invite-join";

export const maxDuration = 300;

export function POST(request: NextRequest) {
  return handleTeamInviteJoinPost(request);
}
