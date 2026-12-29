# Publish a post with a device token

`POST /api/content-mcp` is a stateless Streamable HTTP MCP endpoint. Vercel Deployment Protection stays enabled. The endpoint requires its own bearer device token even when the caller has a browser session or a protection bypass.

Send these headers.

- `Authorization: Bearer <device-token>`
- `X-Actor-Label: <agent-name>` (1–100 ASCII characters including letters, numbers, spaces, `.`, `_`, `/`, `-`, starting with a letter or number)
- `Content-Type: application/json`
- `Accept: application/json, text/event-stream`
- The MCP protocol header negotiated by the SDK
- `x-vercel-protection-bypass` when required by the deployment

Use the device code flow to authorize the program as an editor. The label records who made the call. Active roles determine permissions. Expired, revoked and undated tokens are refused. Contributors can edit their own posts. Admins can edit any post. A new author needs the contributor role.

## Settings

Turn on all four settings together after the CourseBuilder search index is ready.

- `EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN=true` lets staff approve a device without signing in through Rails.
- `BUILDER_CB_POSTS=true` selects the CourseBuilder writers.
- `BUILDER_CB_INDEX=true` selects the CourseBuilder search index.
- `BUILDER_HEADLESS_PUBLISHING=true` enables publishing through the device API and MCP.

If any one is missing or off, the device API keeps its original behavior and MCP offers only the four tools below. The existing creation, publishing and indexing pauses still apply.

## Read and draft

| Tool           | Arguments                                | Permission                                                                                                     |
| -------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `list_posts`   | `limit` (1–50), optional `cursor`        | Requires `read Content`. Admins list all native posts. Other callers list their own. Every result must also pass `read` on the post. |
| `get_post`     | `id`                                     | `read Content` on that post                                                                                    |
| `create_draft` | `title`, `body`, `postType`, `fields`    | `create Content`                                                                                               |
| `update_draft` | `id`, optional `title`, `body`, `fields` | `manage Content` on that post, and its current state must be `draft`                                           |

`postType` is `lesson`, `article`, `podcast` or `course`. Allowed `fields` are `description`, `summary`, `image`, `ogImage`, `github` and `gitpod`. An empty fields object is valid. Send just the changes. An empty string clears a text field. Draft tools reject state, visibility, access, ownership, tags, integration IDs and audit data. Unknown properties are rejected, including nested properties.

With publishing off, the draft tools use the original unlisted draft store. With publishing on, they use the editor's writers and `create_draft` also requires an `idempotencyKey`. Both create tools share keys for the same person. Use a new key for each new post. If the reply is lost, repeat the same call with the same key.

A new post in publishing mode starts as a public-visibility Pro draft with author credit and a first version. It stays out of search until published. `update_draft` checks the state again when saving.

## Publish a lesson

1. Call `create_post` with a new `idempotencyKey`, a `title` and a `postType`. You may also send `body`, draft `fields` and an uploaded `videoResourceId`. If the answer gets lost, repeat the same key. Concurrent calls return the same post for that person. Only the first call returns `created: true`. A repeat returns `created: false` and ignores changes to the input. Use a new key if that post was deleted.
2. Call `update_post` with `id` and only the `fields` that changed. Along with the draft fields it accepts `title`, `body`, `access` (free or pro) and `visibility` (public, unlisted or private). It keeps the current state.
3. Upload a video through `/api/uploads` if needed. Call `attach_video` with `id` and `videoResourceId` to replace the previous video. The caller needs permission for the video and its current parent posts.
4. Read `get_post`. Check `video.ready` and keep `version` and `fields.state`. The answer also includes access, visibility, first publication, tags with the primary tag marked, course membership and the egghead.io address.
5. Call `publish_post` with `id`, `version` and the state you read as `lastKnownState`. Publishing a lesson or replacing its video while published needs one ready video with a playback ID. Other edits and taking the lesson down can continue while a video processes. If the lesson points to a different playback ID, attach the video again. Review the checklist in `warnings` beside the returned `post`.
6. Call `unpublish_post` with `id` to return to draft or `archive_post` with `id` to archive. Edits refresh search and the website after the write commits. Revoke the token with `POST /oauth/revoke` when finished.

## Choose tags

Use `list_tags` for the available IDs and names. Send `set_tags` the post `id`, the complete ordered `tagIds` and a `primaryTagId` from that list. To clear all tags, send an empty list and `null`. An unknown tag returns its ID and leaves the previous list in place.

## Read and order a course

Call `get_course` with the course `id`. Its `items` list has lesson and section details in order. A section can have a title without a slug or access setting. Keep the entire `order` array, including empty sections. Both course tools omit the text version. Read the course text and `version` with `get_post` before publishing.

Call `set_course_lessons` with `id`, the original `order` as `lastKnown`, and the full new `order`. Use `{"id":"lesson-a"}` for a direct lesson and `{"id":"section-a","lessonIds":["lesson-b","lesson-c"]}` for a section. Keep all existing sections and use each lesson at most once. The response names the lessons that left this course in `removedLessonIds`. Their posts and other courses stay intact.

The writer compares the full order under lock. On a conflict, read again and review the new order before retrying. You need permission to manage the course. A linked lesson you cannot read shows only its `id` and `kind`. You can reorder it within the same parent. Adding, removing or moving a lesson between parents requires permission to manage the lesson and the parents involved.

Course posts with lesson posts and one level of existing sections are supported. Imported courses, moves of imported lessons, nested sections and changes to a shared section return `UnsupportedCourse`. A link to another kind of item also prevents an order change. The response includes its ID. When `BUILDER_STRUCTURE_PAUSED` is true, reads still work and order changes return `StructurePaused`.

An explicit lesson access setting normally follows the lesson. Without a clear setting, membership in a published course can change who can watch. The writer checks what the site would show before and after the change. If access would change, it rolls back the entire order. The `LessonAccessChange` error lists each affected lesson in `changes` with its `id`, access `before` and `after`, and a `next` step. For a lesson post, set `fields.access` explicitly with `update_post`, then send the order again. Imported lesson rows cannot be marked here.

If search fails for part of a saved order, the writer still tries every remaining post. `SavedIncomplete` includes the course `id` and the `failedIds` to refresh. Check `get_course`, then call `update_post` with just the ID for each failed post you manage. Ask the owner to refresh any others.

## Device API

Use the same bearer token on `/api/posts`. The optional `X-Actor-Label` defaults to `device-api`. Send JSON with `POST` using the `create_post` arguments. Supply an `idempotencyKey` on every create. A new post returns 201 and `created: true`. A repeat returns 200 and `created: false`. Reusing a deleted post's key returns 409. Read with `GET ?id=...` or `GET ?slug=...`.

Send `PUT` with `id` and optional `fields` and `videoResourceId`. Set `?action=publish`, `?action=unpublish` or `?action=archive` to change the state. Publish requires `lastKnownState` and `version` in the body and returns the post with `warnings`. The video, edits and state change commit together. The existing `DELETE ?id=...` operation also records the device and requires CourseBuilder in this mode.

Post responses include `version`. It is calculated from the current title, body, description and address on every read and checked under lock. Access, visibility, tags and video can change independently. Supply the version on publish. You can also send it on `update_post` or `PUT` to protect an edit. If another writer changed the text, read it again with `get_post` or `GET /api/posts`. Review the new text and its version before deciding whether to retry.

An unavailable post returns `NotFound`. A state conflict returns `currentState`. Read again before deciding whether to publish. For an unsupported post, MCP returns `UnsupportedPost` and the API returns `unsupported_post` with the field names only.

If a write returns `StoreUnavailable`, check what was stored before retrying. For a new post, repeat the same create call with its original key to get its ID. If an edit is there, call `update_post` or `PUT` with just the ID to refresh search and the website. If a delete is uncertain and the post is still there, read it again and decide whether to delete it.

If the post was saved but the final read or search refresh failed, MCP returns `SavedIncomplete` and the API returns `post_saved_update_incomplete`. Both include `id` and, when a fresh read succeeds, `currentState`. Read the post again, then call `update_post` or `PUT` with just the ID to refresh search and the website. If someone deleted the post after your edit, stop. Only repeat `DELETE` to finish your own deletion when the post is still deleted. It checks permission again without recording a second deletion.

Each device change appends the person, token hash, actor label and time to the private `contentMcpAudit` history. Clients cannot set it. The writers omit `post/created` because its only listener sends a Slack message to the author.

## Verification

Use Node 24 and pnpm 11.29.1.

```sh
mise exec node@24 pnpm@11.29.1 -- pnpm check
cd apps/builder-egghead
mise exec node@24 pnpm@11.29.1 -- pnpm typecheck:workshops
mise exec node@24 pnpm@11.29.1 -- pnpm exec vitest run --config vitest.workshops.config.ts
```

If an inherited PATH selects another Node inside scripts, prepend the Node 24 bin directory within the mise shell before invoking pnpm. Confirm `pnpm exec node --version` prints v24.

The root fence intentionally excludes legacy builder files from lint and format. The focused TypeScript configuration and Workshop test command include the new content implementation and tests. Run formatting and syntax lint from `apps/builder-egghead` on the changed content files as well.

The existing isolated MySQL harness includes `test/workshops-mysql/content-store.test.ts`. Set `EGGHEAD_RUNTIME=local` and `WORKSHOP_TEST_DATABASE_URL` to a local test database accepted by the runtime guard, then run the test.

```sh
pnpm exec vitest run --config vitest.workshops-mysql.config.ts test/workshops-mysql/content-store.test.ts
```

This uses uniquely prefixed fixture tables, the published CourseBuilder adapter for creation, the production draft-update SQL, and the same capability/store layer. It exercises create, read, list, edit, audit persistence, stale-snapshot refusal and published-post refusal. It drops only its own fixture tables. Do not point it at a shared or production database.

For the publishing rehearsal, set `STAFF_MYSQL_TEST_URL` and `INVITE_MYSQL_TEST_URL` to separate local MySQL test databases with names ending in `_test`. Run `pnpm --filter @egghead/builder test:switchb` from the root. It blocks Rails and uses a local device token.

## Check the original draft tools with publishing off

Deployment and production writes are separate approvals. This implementation does not run them.

1. Connect an MCP SDK client to the deployed `/api/content-mcp` with the protection bypass header, a valid editor device token and `X-Actor-Label` identifying the proof agent. Keep both secrets in the process environment, not a checked-in file or command argument.
2. Call `tools/list`. Confirm exactly `list_posts`, `get_post`, `create_draft`, `update_draft`.
3. Call `create_draft` with `{title: "Content MCP proof draft", body: "Original proof body", postType: "article", fields: {description: "Draft-only proof"}}`. Retain the returned ID.
4. Call `update_draft` with that ID and `{title: "Content MCP proof draft edited", body: "Edited proof body"}`.
5. Call `get_post` with the ID. Confirm the edited title and body and `state=draft`. Call `list_posts` as the same person and follow cursors if needed to find it.
6. Inspect the native row privately: confirm two audit entries with the expected user, label and hashed token identity. Do not copy credentials or customer rows into PRs or fixtures.
7. Confirm a revoked device token cannot use the content endpoint or create through `/api/posts`. Restore or replace the dedicated proof token only through its normal token lifecycle.

Run this from `apps/builder-egghead` only after the desk has authorized the target deployment and draft write. Supply secrets through the process environment: `CONTENT_MCP_DEVICE_TOKEN`, `CONTENT_MCP_REVOKED_TOKEN` (a dedicated token already revoked through its normal lifecycle), and `VERCEL_AUTOMATION_BYPASS_SECRET`. Set `CONTENT_MCP_BASE_URL` to the exact authorized deployment origin. The script leaves one draft and prints only its new resource ID.

```sh
pnpm exec tsx --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
const required = (key) => {
  const value = process.env[key]
  assert(value, `Missing ${key}`)
  return value
}
const base = new URL(required('CONTENT_MCP_BASE_URL'))
assert.equal(base.protocol, 'https:')
const token = required('CONTENT_MCP_DEVICE_TOKEN')
const revoked = required('CONTENT_MCP_REVOKED_TOKEN')
assert.notEqual(token, revoked)
const bypass = required('VERCEL_AUTOMATION_BYPASS_SECRET')
const headers = {
  Authorization: `Bearer ${token}`,
  'X-Actor-Label': 'desk-content-proof',
  'x-vercel-protection-bypass': bypass,
}
const client = new Client({ name: 'desk-content-proof', version: '1' })
try {
  await client.connect(new StreamableHTTPClientTransport(new URL('/api/content-mcp', base), {
    requestInit: { headers },
  }))
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name),
    ['list_posts', 'get_post', 'create_draft', 'update_draft'])
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    assert.notEqual(result.isError, true, 'Content tool refused the proof operation')
    assert(result.structuredContent)
    return result.structuredContent
  }
  const created = await call('create_draft', {
    title: 'Content MCP proof draft', body: 'Original proof body', postType: 'article', fields: {},
  })
  assert.equal(typeof created.id, 'string')
  console.log(`Proof draft ID: ${created.id}`)
  await call('update_draft', { id: created.id, title: 'Content MCP proof draft edited', body: 'Edited proof body' })
  const read = await call('get_post', { id: created.id })
  assert.equal(read.fields.title, 'Content MCP proof draft edited')
  assert.equal(read.fields.body, 'Edited proof body')
  assert.equal(read.fields.state, 'draft')
  const revokedHeaders = {
    ...headers, Authorization: `Bearer ${revoked}`, 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  const deniedMcp = await fetch(new URL('/api/content-mcp', base), {
    method: 'POST', headers: revokedHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(deniedMcp.status, 401)
  const deniedPosts = await fetch(new URL('/api/posts', base), {
    method: 'POST', headers: revokedHeaders,
    body: JSON.stringify({ title: 'Must never be created', postType: 'article' }),
  })
  assert.equal(deniedPosts.status, 401)
} finally {
  await client.close()
}
JS
```

Using the desk's read-only database access, inspect only `fields.contentMcpAudit` on that returned resource ID. Require exactly two entries with the expected person, `actorLabel=desk-content-proof`, and `tokenId` equal to SHA-256 of the proof token; never paste the token into SQL. Retain a redacted pass/fail receipt rather than the raw row. HTTP success alone does not prove this audit check.

Leave the proof as a draft. Do not publish or delete it through this slice.
