# Publish a lesson from the command line

Start with the final video file and an editor account. Contributors manage their own posts. Admins can manage any post. The program acts with the current rights of the person who approves it. Only publish content you have permission to put on egghead.io.

## 1. Sign in

Use Node 24 and pnpm from the repository root with dependencies installed. These shell examples use `jq` to pass results between commands. Keep the files in a private working directory outside the checkout.

```sh
builder="$PWD/apps/builder-egghead"
content() { (cd "$builder" && pnpm exec tsx scripts/content.ts "$@"); }
umask 077
work=$(mktemp -d)
content --help
content login
```

Login shows a verification address and a short code on standard error. Open the address, sign in and approve that code within ten minutes. Wait for `ok: true`. No browser session or token argument is needed for later commands. The command writes one JSON object to standard output. A nonzero exit means stop and check `error`, `fix` and `next_actions`.

The default server is `https://builder.egghead.io`. Use `EGGHEAD_BUILDER_URL` only for another trusted HTTPS builder origin. Login stores the device token in `$XDG_CONFIG_HOME/egghead/<host>/token` (default `~/.config/egghead/<host>/token`) with mode `0600`. Keep token files and upload receipts private. Tokens expire after 30 days. Use `content logout` before switching users.

**Check the mode before creating a post.** Publishing needs all four settings together. The CLI never switches them on.

- `EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN=true` enables native staff sign-in.
- `BUILDER_CB_POSTS=true` selects CourseBuilder post writers.
- `BUILDER_CB_INDEX=true` selects the CourseBuilder search index.
- `BUILDER_HEADLESS_PUBLISHING=true` exposes the publishing tools.

If any setting is off, MCP lists only `list_posts`, `get_post`, `create_draft` and `update_draft`. The original draft store creates unlisted drafts without a retry key. The post and upload APIs keep their previous behavior. The CLI refuses upload in this mode. Existing pauses on creation, publishing, indexing and course editing still apply.

## 2. Create and edit a draft

Use a new `idempotencyKey` for each new post. Keep the same input file for retries. The following key is an example for a single lesson.

```sh
cat > "$work/create.json" <<'JSON'
{
  "idempotencyKey": "array-filter-walkthrough-01",
  "postType": "lesson",
  "title": "Filter an array by a property",
  "body": "Keep the records that match a condition.",
  "fields": { "description": "Use Array.filter to select active records." }
}
JSON
content call create_post "$work/create.json" > "$work/created.json"
id=$(jq -er '.result.id' "$work/created.json")
jq '{created: .result.created, post: .result.fields}' "$work/created.json"
jq -n --arg id "$id" '{id: $id}' > "$work/post.json"
```

If the response is lost, repeat `create_post` with the same file. Both create tools share keys per person. `created: false` means nothing was written. Review the returned stored text before editing. Concurrent requests also return one post. A new draft has public visibility and defaults to Pro. It stays out of search until published.

Choose access deliberately. The example below makes the lesson free when published. Use `pro` for members only.

```sh
jq '. + {fields: {access: "free", visibility: "public"}}' "$work/post.json" > "$work/edit.json"
content call update_post "$work/edit.json"
```

- `create_post` accepts `lesson`, `article`, `podcast` or `course`, a title of 2–90 characters, optional `body`, `fields` and `videoResourceId`. Draft fields are `description`, `summary`, `image`, `ogImage`, `github` and `gitpod`.
- `update_post` changes only supplied fields, including `title`, `body`, `access` and `visibility` (public, unlisted or private). Send the last read `version` alongside `id` to check for text changes. Use state-changing tools to publish or withdraw.
- `create_draft` requires `title`, `postType`, `body`, `fields` and, in publishing mode, `idempotencyKey`. Empty body and `{}` are valid. `update_draft` takes `id` and optional `title`, `body` and `fields`. It checks the post is still a draft.
- To find a post again, call `list_posts` with `{"limit":10}`. Pass `nextCursor` as `cursor` until it is null. Limits range from 1 to 50.

## 3. Upload and check the video

Use an absolute file path. An upload replaces the video's link on this post. Do this on the draft before publishing.

```sh
content upload "$HOME/Videos/filter.mp4" --post "$id" > "$work/upload.json"
video=$(jq -er '.result.videoResourceId' "$work/upload.json")
content call get_post "$work/post.json" > "$work/read.json"
jq --arg video "$video" '.result.video | {id, state, ready, matching: (.id == $video)}' "$work/read.json"
```

The upload reply confirms the request. The worker attaches the video later. Repeat the read until the returned video ID matches and `ready` is true. If processing fails, check the source and upload a corrected file. To reuse an existing video instead, call `attach_video` with `id` and `videoResourceId`. You need access to the video and all its parent posts.

If interrupted, repeat the same upload command as the same editor on the same machine. The CLI streams the file, saves the file address and retry key beside the token, then submits the upload. It reuses that receipt for identical bytes and the same post. Changing the bytes starts a new upload. A retry during processing or duplicate delivery of a job can leave an unused copy at Mux. The post ends up with one video.

## 4. Set tags, author and course

Call `list_tags` with `{}`. Choose existing IDs and send the complete list. The primary ID must be one of them. To clear tags, send `[]` and `null`.

```sh
printf '{}\n' > "$work/empty.json"
content call list_tags "$work/empty.json"
# Replace the example ID with one returned above.
jq '. + {tagIds: ["tag-id"], primaryTagId: "tag-id"}' "$work/post.json" > "$work/tags.json"
content call set_tags "$work/tags.json"
```

An admin can use `set_author` with `id` and `userId` for an active contributor with a display name. The author credit and search change together. Coauthors keep their credits. Talks require a manual change.

To include the lesson in a course, read `get_course` with its `id`. Keep the whole `order` array, including empty sections. For example, to insert a lesson second after a direct lesson, use `set_course_lessons` with a file like this, substituting the actual IDs and the exact order read.

```json
{
  "id": "course-id",
  "lastKnown": [{ "id": "first" }, { "id": "section", "lessonIds": ["third"] }],
  "order": [{ "id": "first" }, { "id": "lesson-id" }, { "id": "section", "lessonIds": ["third"] }]
}
```

Keep every existing section and use each lesson once at most. Omitted lessons leave this course only. The reply lists `removedLessonIds`. Reordering within one parent needs permission on the course. Adding, removing or changing parents also needs permission on each affected lesson and parent. A lesson you cannot read shows only ID and kind. Course tools omit text versions. Use `get_post` for the course text before publishing it.

If the order would change who can watch a lesson, the entire change is refused. Review `changes` and set each affected lesson's access explicitly with `update_post` first. Then retry the same order. Imported lessons require separate editing. Publishing, withdrawing, archiving, deleting or changing a course's visibility can also change lesson access. Those actions succeed with `warnings`. A draft warning describes future access. If a warning gives only the lesson ID, tell its owner.

## 5. Review the transcript

```sh
jq -n --arg video "$video" '{videoResourceId: $video}' > "$work/video.json"
content call get_transcript "$work/video.json"
jq '. + {timestamps: true}' "$work/video.json" > "$work/timed.json"
content call get_transcript "$work/timed.json" > "$work/transcript.json"
jq '.result | {videoResourceId, version, deepgramResults}' "$work/transcript.json" > "$work/correction.json"
```

Edit `correction.json` before calling `content call set_transcript "$work/correction.json"`. In `deepgramResults.channels[0].alternatives[0]`, both caption formats use `words[].punctuated_word`. The page uses `paragraphs.paragraphs[].sentences[].text`, falling back to `transcript` without paragraphs. Correct both places. Changing `word` alone has no visible effect. Keep the other results and original times unless correcting timing. Changed times must be ordered and stay within the larger of the duration and the latest stored end time. Read back the text and keep the new transcript version for further edits.

If there are no words, use `content call redo_transcript "$work/video.json"`. The video must belong to exactly one post you manage. A link only to an event does not qualify. The new transcription replaces every correction, even edits saved while it runs. Wait for completion before editing again.

## 6. Publish and verify

Read the post again. Check the actual title, body, description, address, access, visibility, video, tags and courses. Confirm the audio, screen and text are ready. Review every warning.

```sh
content call get_post "$work/post.json" > "$work/review.json"
jq '.result' "$work/review.json"
jq -e --arg video "$video" '
  .result | select(.fields.state == "draft" and .fields.visibility == "public"
    and .video.id == $video and .video.ready == true and .version != null)
  | {id, version, lastKnownState: .fields.state}
' "$work/review.json" > "$work/publish.json"
```

Stop if the checks fail. After reviewing the content, run the following commands.

```sh
content call publish_post "$work/publish.json"
content call get_post "$work/post.json" > "$work/published.json"
jq -e '.result | select(.fields.state == "published") | {url, fields, tags, video, courses}' "$work/published.json"
```

Open the returned `url` and verify the lesson, playback and free or members-only access. Publishing checks the required `lastKnownState` and `version`. The version covers title, body, description and address only. Access, visibility, tags, video, lesson membership and order can change independently. A lesson needs a ready video with a playback ID.

Use `unpublish_post` with `post.json` to return to draft, or `archive_post` with that file to retire the post. Finish with `content logout`. It revokes the token before removing the file. Keep input files and upload receipts until all writes are confirmed.

## API reference

`POST /api/content-mcp` is stateless. Send the device token as a Bearer header, `X-Actor-Label`, JSON content type, `Accept: application/json, text/event-stream` and the MCP protocol version. Labels start with a letter or digit and use 1–100 ASCII letters, digits, spaces, dots, underscores, slashes or hyphens. The CLI uses `content-cli`. Send JSON-RPC `tools/list` or `tools/call` with `params.name` and `params.arguments`. Read `result.structuredContent` on success. If `result.isError` is true, read `result.content[0].text`. Deployment protection is separate from device authorization.

The device API uses the same token. `X-Actor-Label` defaults to `device-api`. With publishing enabled, `POST /api/posts` accepts the `create_post` body and returns 201 for a new post or 200 on replay. Read with `GET /api/posts?id=…` or `?slug=…`. Send `PUT /api/posts` with `id` and optional `fields`, `version` and `videoResourceId`. Use `?action=publish`, `?action=unpublish` or `?action=archive` to change state. Publishing also requires `lastKnownState` and `version`. `DELETE /api/posts?id=…` deletes a post. The post writers keep the device audit private and omit `post/created` because its only listener sends a Slack message to the author.

For direct uploads, request `GET /api/uploads/signed-url?objectName=…`, PUT the bytes to `signedUrl` without the device token, then POST `/api/uploads/new` with `file.url` set to `publicUrl`, optional `file.name`, `metadata.parentResourceId` and an optional top-level `idempotencyKey` (1–200 characters). The server derives `videoResourceId` from caller, post, key and file address. Repeat all four values. A stored ID returns immediately without another job. Without a key the existing upload behavior applies.

## When a call fails

| Code or response | What to do |
| --- | --- |
| `Usage`, `InputFile`, `InvalidOrigin`, `PrivateFile` | Check `--help`, file permissions, JSON object shape and the HTTPS origin. Use regular files owned by you. |
| `DeviceUnavailable`, `too_many_requests`, `server_error` | Wait a minute before starting login again. |
| `authorization_pending` | Finish approval. The CLI waits between polls. |
| `LoginFailed`, `expired_token`, `access_denied`, `invalid_request`, `unsupported_grant_type`, `temporarily_unavailable` | Start login again. Direct clients must send the device code in form data using the device grant type. |
| `LoginRequired`, `invalid_token`, HTTP 401 | Check editor access and sign in again. Check the actor label for direct calls. |
| `LogoutFailed` | Revocation was unconfirmed. Keep the file and retry logout. |
| `PublishingOff`, `UnknownTool` | Verify the tool name and ask the operator to check all four settings. |
| `UploadInterrupted` | Repeat the upload with the same file, machine, editor and post. |
| `InvalidInput`, HTTP 400 | Correct missing, invalid or extra fields. Keep the original retry key. |
| `Forbidden`, `Unauthorized`, `ApprovalDenied`, HTTP 403 | Check the caller's current role and permissions. Ask the owner or an admin for help. |
| `NotFound` | Check the ID and whether the caller can read or manage that content. |
| `UnsupportedPost`, `UnsupportedCredits`, `AuthorUnavailable` | Use a supported native post, resolve unusual credits manually, or pick an active contributor. |
| `Conflict`, `post_state_conflict` | Read the post, transcript or course again and review changes. Check the video, tag IDs and any `currentState`. Only use a new create key for an intentionally new post. |
| `VersionCollision` | Stop and ask the operator to check version history. |
| `UnsupportedCourse`, `StructurePaused` | Keep one level of existing sections and native lesson posts. Ask the operator about paused changes, imports or shared sections. |
| `LessonAccessChange` | Follow each lesson's `next` step. No order change was saved. |
| `TranscriptUnavailable`, `VideoParentConflict` | Wait for processing, check for exactly one parent post and request a new transcript if needed. |
| `InvalidTranscript` | Start from timestamped results. Match caption words to sentence text and check times. |
| `TranscriptSavedIncomplete` | Read the saved correction and resubmit with the new version to refresh captions. |
| `SavedIncomplete`, `post_saved_update_incomplete` | The save committed. Check the post or order. Refresh with `update_post` using just the ID for each affected post or `failedIds` entry you manage. Ask other owners to refresh theirs. Repeat a delete only to finish your own confirmed deletion. |
| `StoreUnavailable`, `RequestFailed`, `InvalidOutput`, HTTP 5xx | Check the stored result before retrying a write. For creation repeat the same call with the same key. After an uncertain restart wait a few minutes, then call `get_transcript`. Retry `redo_transcript` if the version is unchanged or there is still no transcript. |

The post API also uses `unsupported_post`, `unsupported_credits`, `author_unavailable`, `invalid_transcript`, `transcript_unavailable`, `video_parent_conflict`, `transcript_saved_incomplete`, `unsupported_course`, `structure_paused`, `lesson_access_change` and `post_version_collision` for the corresponding tool errors.
