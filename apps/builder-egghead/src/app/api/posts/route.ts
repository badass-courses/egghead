import { NextRequest, NextResponse } from "next/server";
import { getAllPostsForUser } from "@/lib/posts/read";
import { getUserAbilityForRequest } from "@/server/ability-for-request";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
const headers = {
  ...corsHeaders,
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Actor-Label",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers });
}

async function posts(request: NextRequest) {
  const identity = await getUserAbilityForRequest(request);
  const unauthorized = () => NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  if (!identity.user) return unauthorized();

  const { searchParams } = request.nextUrl;
  const read = request.method === "GET" || request.method === "HEAD";
  if (read && !searchParams.has("id") && !searchParams.has("slug")) {
    if (identity.ability.cannot("read", "Content")) return unauthorized();
    return NextResponse.json(await getAllPostsForUser(identity.user.id), { headers: corsHeaders });
  }

  const { devicePostRequest } = await import("@/lib/content/device-posts");
  return devicePostRequest(request, identity, headers);
}

export { posts as GET, posts as POST, posts as PUT, posts as DELETE };
