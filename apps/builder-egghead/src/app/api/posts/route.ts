import { NextRequest, NextResponse } from "next/server";
import { courseBuilderAdapter } from "@/db";
import { PostActionSchema, PostStateSchema } from "@/lib/posts";
import { ClientPostUpdateSchema, sentAccess, trustedPostUpdate } from "@/lib/posts/client-update";
import {
  newPostSchema,
  PostWriteRefusal,
  usesCourseBuilderPosts,
  writeNewPostToDatabase,
} from "@/lib/posts-new-query";
import { getAllPostsForUser, getPost } from "@/lib/posts/read";
import {
  deletePostFromDatabase,
  PostStateConflict,
  PostUpdateIncomplete,
  writePostUpdateToDatabase,
} from "@/lib/posts/write-internal";
import { PostVersionCollisionError } from "@/lib/posts-version-query";
import { getUserAbilityForRequest } from "@/server/ability-for-request";
import { canAttachVideo } from "@/server/video-parent-access";
import { subject } from "@casl/ability";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const deviceHeaders = {
  ...corsHeaders,
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Actor-Label",
};

const refusal = ({ message, code, status }: PostWriteRefusal) =>
  NextResponse.json({ error: message, code }, { status, headers: corsHeaders });

export async function OPTIONS() {
  return NextResponse.json(
    {},
    { headers: process.env.BUILDER_HEADLESS_PUBLISHING === "true" ? deviceHeaders : corsHeaders },
  );
}

export async function GET(request: NextRequest) {
  const identity = await getUserAbilityForRequest(request);
  const { ability, user } = identity;
  if (
    identity.user &&
    process.env.BUILDER_HEADLESS_PUBLISHING === "true" &&
    (request.nextUrl.searchParams.has("id") || request.nextUrl.searchParams.has("slug"))
  ) {
    const { devicePostRequest } = await import("@/lib/content/device-posts");
    return devicePostRequest(request, identity, deviceHeaders);
  }
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  const { searchParams } = new URL(request.url);
  const slug = searchParams.get("slug");

  if (slug) {
    const post = await getPost(slug);
    if (!post) {
      return NextResponse.json({ error: "Post not found" }, { status: 404, headers: corsHeaders });
    }
    if (ability.can("read", subject("Content", post))) {
      return NextResponse.json(post, { headers: corsHeaders });
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  if (ability.cannot("read", "Content")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  const posts = await getAllPostsForUser(user?.id);
  return NextResponse.json(posts, { headers: corsHeaders });
}

export async function POST(request: NextRequest) {
  const identity = await getUserAbilityForRequest(request);
  const { ability, user } = identity;
  if (identity.user && process.env.BUILDER_HEADLESS_PUBLISHING === "true") {
    const { devicePostRequest } = await import("@/lib/content/device-posts");
    return devicePostRequest(request, identity, deviceHeaders);
  }

  if (ability.cannot("create", "Content")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  const body = await request.json();
  const validatedData = newPostSchema().safeParse(body);

  if (!validatedData.success) {
    return NextResponse.json({ error: validatedData.error }, { status: 400, headers: corsHeaders });
  }

  // Same rule as createPost: only a video the caller may attach (sec-20261214-041).
  const videoResourceId = validatedData.data.videoResourceId;
  if (videoResourceId && !(await canAttachVideo(ability, videoResourceId))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: corsHeaders });
  }

  try {
    const newPost = await writeNewPostToDatabase({
      title: validatedData.data.title,
      videoResourceId: validatedData.data.videoResourceId || undefined,
      postType: validatedData.data.postType,
      createdById: user.id,
    });
    return NextResponse.json(newPost, { status: 201, headers: corsHeaders });
  } catch (error) {
    if (error instanceof PostWriteRefusal) {
      return refusal(error);
    }
    return NextResponse.json(
      { error: "Failed to create post" },
      { status: 500, headers: corsHeaders },
    );
  }
}

export async function PUT(request: NextRequest) {
  const identity = await getUserAbilityForRequest(request);
  const { ability, user } = identity;
  if (identity.user && process.env.BUILDER_HEADLESS_PUBLISHING === "true") {
    const { devicePostRequest } = await import("@/lib/content/device-posts");
    return devicePostRequest(request, identity, deviceHeaders);
  }
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  const body = await request.json();
  const { searchParams } = new URL(request.url);
  const actionInput = PostActionSchema.safeParse(searchParams.get("action") || "save");

  if (!actionInput.success) {
    return NextResponse.json({ error: "Invalid action" }, { status: 400, headers: corsHeaders });
  }

  const action = actionInput.data;

  // Same client allowlist as updatePost: server-owned fields and an unvetted
  // videoResourceId never reach the writer (sec-20261214-041).
  const validatedData = ClientPostUpdateSchema.safeParse(body);

  if (!validatedData.success) {
    return NextResponse.json({ error: validatedData.error }, { status: 400, headers: corsHeaders });
  }

  const local = usesCourseBuilderPosts();
  const lastKnownState = PostStateSchema.optional().safeParse(
    local && action === "publish" ? body.lastKnownState : undefined,
  );
  if (!lastKnownState.success) {
    return NextResponse.json(
      { error: "Invalid lastKnownState" },
      { status: 400, headers: corsHeaders },
    );
  }

  // CourseBuilder creates versions inside the save, after checking publication.
  const originalPost = await getPost(validatedData.data.id, { initializeVersion: !local });

  if (!originalPost) {
    return NextResponse.json({ error: "Post not found" }, { status: 404, headers: corsHeaders });
  }

  if (ability.cannot("manage", subject("Content", originalPost))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  try {
    const updatedPost = await writePostUpdateToDatabase({
      currentPost: originalPost,
      postUpdate: await trustedPostUpdate(originalPost, validatedData.data, ability),
      chosenAccess: sentAccess(originalPost, validatedData.data),
      lastKnownState: lastKnownState.data,
      action,
      updatedById: user.id,
    });
    return NextResponse.json(updatedPost, { headers: corsHeaders });
  } catch (error) {
    if (error instanceof PostWriteRefusal) {
      return refusal(error);
    }
    if (error instanceof PostVersionCollisionError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 409, headers: corsHeaders },
      );
    }
    if (error instanceof PostStateConflict) {
      return NextResponse.json(
        { error: error.message, code: "post_state_conflict", currentState: error.currentState },
        { status: 409, headers: corsHeaders },
      );
    }
    if (error instanceof PostUpdateIncomplete) {
      console.error("Post saved but update incomplete", error.cause);
      return NextResponse.json(
        { error: error.message, code: "post_saved_update_incomplete" },
        { status: 500, headers: corsHeaders },
      );
    }
    console.error("Failed to update post", error);
    return NextResponse.json(
      { error: "Failed to update post" },
      { status: 500, headers: corsHeaders },
    );
  }
}

export async function DELETE(request: NextRequest) {
  const identity = await getUserAbilityForRequest(request);
  const { ability, user } = identity;
  if (identity.user && process.env.BUILDER_HEADLESS_PUBLISHING === "true") {
    const { devicePostRequest } = await import("@/lib/content/device-posts");
    return devicePostRequest(request, identity, deviceHeaders);
  }
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");

  if (!id) {
    return NextResponse.json({ error: "Missing post ID" }, { status: 400, headers: corsHeaders });
  }
  const postToDelete = await courseBuilderAdapter.getContentResource(id);

  if (!postToDelete) {
    return NextResponse.json({ error: "Post not found" }, { status: 404, headers: corsHeaders });
  }

  if (ability.cannot("delete", subject("Content", postToDelete))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  try {
    await deletePostFromDatabase(id);
    return NextResponse.json({ message: "Post deleted successfully" }, { headers: corsHeaders });
  } catch {
    return NextResponse.json(
      { error: "Failed to delete post" },
      { status: 500, headers: corsHeaders },
    );
  }
}
