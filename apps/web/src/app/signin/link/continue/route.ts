import type { NextRequest } from "next/server";
import { handleSignInLinkPost } from "../../../../signup/signin-link-click";

export const maxDuration = 300;

export function POST(request: NextRequest) {
  return handleSignInLinkPost(request);
}
