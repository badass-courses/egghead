import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getAbility } from "../../src/ability";
import { authenticateDevice } from "../../src/server/device-identity";
import { contentStoreLayer } from "../../src/lib/content/store";
import { decideAccess } from "../../src/server/access-policy";

const { identityLookup, storeOpened } = vi.hoisted(() => ({
  identityLookup: vi.fn(),
  storeOpened: vi.fn(),
}));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: identityLookup }));
vi.mock("@/lib/content/publishing", () => ({ publishingStore: vi.fn() }));
vi.mock("@/lib/content/coursebuilder-store", () => ({
  courseBuilderContentStore: () => {
    storeOpened();
    return contentStoreLayer({
      read: async () => {
        throw new Error("Unexpected database read");
      },
      list: async () => {
        throw new Error("Unexpected database list");
      },
      create: async () => {
        throw new Error("Unexpected database write");
      },
      compareAndSwap: async () => {
        throw new Error("Unexpected database write");
      },
    });
  },
}));
import { DELETE, GET, POST } from "../../src/app/api/content-mcp/route";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
const request = (actorLabel?: string) =>
  new NextRequest("https://example.invalid/api/content-mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer synthetic-token",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
      ...(actorLabel ? { "X-Actor-Label": actorLabel } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
it("HTTP refuses unauthenticated calls and invalid agent labels before opening the store", async () => {
  identityLookup.mockResolvedValue({ user: null, ability: getAbility(), tokenId: null });
  expect((await POST(request("agent"))).status).toBe(401);
  const identity = await authenticateDevice("Bearer synthetic-token", async () => ({
    revokedAt: null,
    // A NULL expiry is refused; a live editor token needs a future one.
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    verifiedBy: {
      id: "author",
      roles: [
        {
          active: true,
          deletedAt: null,
          role: {
            id: "r",
            name: "contributor",
            active: true,
            deletedAt: null,
            description: null,
            createdAt: null,
            updatedAt: null,
          },
        },
      ],
    },
  }));
  identityLookup.mockResolvedValue(identity);
  expect((await POST(request())).status).toBe(401);
  expect(storeOpened).not.toHaveBeenCalled();
  const response = await POST(request("test-agent"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    result: {
      tools: [
        { name: "list_posts" },
        { name: "get_post" },
        { name: "create_draft" },
        { name: "update_draft" },
      ],
    },
  });
  expect(storeOpened).toHaveBeenCalledOnce();
});
it("HTTP fails closed on identity service failure and refuses GET/DELETE", async () => {
  identityLookup.mockRejectedValue(new Error("offline"));
  expect((await POST(request("agent"))).status).toBe(503);
  expect(storeOpened).not.toHaveBeenCalled();
  expect(GET().status).toBe(405);
  expect(DELETE().status).toBe(405);
});
it("proxy delegates only bearer content MCP calls, without weakening editor action rules", () => {
  const anonymous = { signedIn: false, roles: [], hasBearer: false };
  expect(decideAccess("/api/content-mcp", anonymous)).toBe("deny");
  expect(decideAccess("/api/content-mcp", { ...anonymous, hasBearer: true })).toBe("allow");
  expect(decideAccess("/api/content-mcp-other", { ...anonymous, hasBearer: true })).toBe("deny");
  expect(
    decideAccess("/api/content-mcp", { ...anonymous, hasBearer: true, serverAction: true }),
  ).toBe("deny");
});

const writes = [
  "create_draft",
  "update_draft",
  "create_post",
  "update_post",
  "attach_video",
  "publish_post",
  "unpublish_post",
  "archive_post",
  "list_tags",
  "set_tags",
  "get_course",
  "set_course_lessons",
  "delete_empty_section",
  "set_author",
  "get_transcript",
  "set_transcript",
  "redo_transcript",
];

const settings = [
  "BUILDER_HEADLESS_PUBLISHING",
  "BUILDER_CB_POSTS",
  "BUILDER_CB_INDEX",
  "EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN",
];

async function toolsWithSettings(missing?: string) {
  const user = { id: "author", name: null, roles: [] };
  identityLookup.mockResolvedValue({ user, tokenId: "token-hash", ability: getAbility({ user }) });
  for (const name of settings) vi.stubEnv(name, missing === name ? undefined : "true");
  const listed = await (await POST(request("test-agent"))).json();
  const draft = listed.result.tools.find((tool: { name: string }) => tool.name === "create_draft");
  expect(draft.inputSchema.required.includes("idempotencyKey")).toBe(!missing);
  expect(draft.annotations.idempotentHint).toBe(!missing);
  expect(draft.outputSchema.required.includes("created")).toBe(!missing);
  if (!missing) {
    const description = (name: string) =>
      listed.result.tools.find((tool: { name: string }) => tool.name === name).description;
    expect(description("create_draft")).toMatch(/created=false.*nothing was written.*stored text/i);
    expect(description("get_transcript")).toMatch(/no words.*redo_transcript/i);
    expect(description("set_transcript")).toMatch(/punctuated_word.*sentence.*text/i);
    expect(description("redo_transcript")).toMatch(/replaces.*corrections.*while.*wait/i);
    const remove = listed.result.tools.find((tool: { name: string }) => tool.name === "delete_empty_section");
    expect(remove.annotations.destructiveHint).toBe(true);
    expect(remove.inputSchema.required).toEqual(["id", "sectionId", "lastKnown"]);
    for (const name of ["get_post", "update_post", "publish_post"])
      expect(description(name)).toMatch(/lesson list.*order/i);
  }
  return listed.result.tools.map((tool: { name: string }) => tool.name);
}

it("lists publishing tools when all settings are enabled", async () => {
  expect(await toolsWithSettings()).toEqual(["list_posts", "get_post", ...writes]);
});

it.each(["create_draft", "create_post"])("reports all missing or invalid inputs for %s", async (name) => {
  await toolsWithSettings();
  const response = await POST(
    new NextRequest(request("test-agent"), {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { title: "x", postType: "invalid-value" } },
      }),
    }),
  );
  const result = (await response.json()).result;
  expect(result.isError).toBe(true);
  const error = JSON.parse(result.content[0].text);
  expect(error.code).toBe("InvalidInput");
  for (const field of ["title", "postType", "idempotencyKey"]) expect(error.message).toContain(field);
  expect(error.message).not.toContain("invalid-value");
});

it.each(settings)("keeps the original tools without %s", async (missing) => {
  expect(await toolsWithSettings(missing)).toEqual([
    "list_posts",
    "get_post",
    "create_draft",
    "update_draft",
  ]);
  const response = await POST(
    new NextRequest(request("test-agent"), {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_post", arguments: {} },
      }),
    }),
  );
  expect((await response.json()).result).toMatchObject({
    isError: true,
    content: [{ text: "Unknown content capability" }],
  });
});
