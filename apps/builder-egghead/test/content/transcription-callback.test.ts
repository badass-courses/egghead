import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * sec-20261214-049: the Deepgram callback writes a video's transcript, SRT and
 * word-level SRT for whatever videoResourceId its URL names, on a public path.
 * These run the real route, the real @coursebuilder/next handler and the real
 * @coursebuilder/server transcription case; storage, Inngest, auth and the
 * unrelated providers are faked.
 */

const SECRET = "synthetic-nextauth-secret";
const mocks = vi.hoisted(() => ({
  env: {
    NEXTAUTH_SECRET: "synthetic-nextauth-secret" as string | undefined,
    COURSEBUILDER_URL: "https://builder.test",
    DEEPGRAM_API_KEY: "synthetic-deepgram-key",
  },
  getContentResource: vi.fn(),
  createContentResource: vi.fn(),
  addResourceToResource: vi.fn(),
  save: vi.fn(),
  send: vi.fn(),
  fetch: vi.fn(),
  session: vi.fn(),
}));
const emptyRequestScope = vi.hoisted(() => () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => undefined }),
}));

vi.mock("server-only", () => ({}));
// @coursebuilder/next reads the request's headers and cookies through
// next/headers, which needs a Next request scope; an empty request stands in.
vi.mock("next/headers", emptyRequestScope);
vi.mock("next/headers.js", emptyRequestScope);
vi.mock("@/env.mjs", () => ({ env: mocks.env }));
vi.mock("@/coursebuilder/save-transcription", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/coursebuilder/save-transcription")>()),
  saveTranscription: mocks.save,
}));
vi.mock("@/db", () => ({
  courseBuilderAdapter: {
    getContentResource: mocks.getContentResource,
    createContentResource: mocks.createContentResource,
    addResourceToResource: mocks.addResourceToResource,
  },
  db: {},
}));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/server/auth", () => ({
  getServerAuthSession: mocks.session,
  getSdkAuthConfig: () => ({}),
}));
vi.mock("@/coursebuilder/openai-provider", () => ({
  openaiProvider: { id: "openai-test", name: "OpenAI", type: "llm", options: {} },
}));
vi.mock("@/coursebuilder/stripe-provider", () => ({
  stripeProvider: { id: "stripe-test", name: "Stripe", type: "payment", options: {} },
}));

import type { CourseBuilderAction } from "@coursebuilder/core/types";
import { GET, POST } from "../../src/app/api/coursebuilder/[...nextCourseBuilder]/route";
import {
  isTranscriptionCallback,
  verifyTranscriptionCallbacks,
} from "../../src/coursebuilder/transcription-callback-guard";
import { signTranscriptionCallback } from "../../src/coursebuilder/transcription-callback-signature";
import { transcriptProvider } from "../../src/coursebuilder/transcript-provider";

const word = { word: "hi", start: 0, end: 1, confidence: 1, punctuated_word: "Hi" };
const results = {
  channels: [{ alternatives: [{ transcript: "Hi", words: [word] }] }],
  utterances: [{ id: "u1", start: 0, end: 1, confidence: 1, channel: 0, transcript: "Hi", words: [word] }],
};
const now = () => Math.floor(Date.now() / 1000);

const post = (path: string, params: Record<string, string>) =>
  new NextRequest(`https://builder.test${path}?${new URLSearchParams(params).toString()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ results }),
  });
const callback = (params: Record<string, string>) => POST(post("/api/coursebuilder/webhook/deepgram", params));
const signed = (videoResourceId: string, exp = now() + 3600, secret = SECRET) => ({
  videoResourceId,
  exp: String(exp),
  sig: signTranscriptionCallback(secret, videoResourceId, exp),
});

const expectNoWrite = () => {
  expect(mocks.getContentResource).not.toHaveBeenCalled();
  expect(mocks.createContentResource).not.toHaveBeenCalled();
  expect(mocks.addResourceToResource).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.NEXTAUTH_SECRET = SECRET;
  mocks.getContentResource.mockImplementation(async (id: string) =>
    id === "video_1" ? { id, type: "videoResource", createdById: "uploader", fields: {} } : null,
  );
  mocks.send.mockResolvedValue({ ids: [] });
  mocks.session.mockResolvedValue({ session: null });
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ request_id: "dg" }), { status: 200 }));
  vi.stubGlobal("fetch", mocks.fetch);
});

describe("transcription callbacks must be signed (sec-20261214-049)", () => {
  it("refuses an unsigned callback with 401 and writes nothing", async () => {
    expect((await callback({ videoResourceId: "video_1" })).status).toBe(401);
    expectNoWrite();
  });

  it("logs a refusal as a fixed code, without the address", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await callback(signed("video_1", now() - 60));
    mocks.env.NEXTAUTH_SECRET = undefined;
    await callback(signed("video_1"));
    expect(log.mock.calls.flat()).toEqual([
      '{"event":"transcription.callback.refused","reason":"bad_signature"}',
      '{"event":"transcription.callback.refused","reason":"no_secret"}',
    ]);
    log.mockRestore();
  });

  it("refuses a forged signature", async () => {
    expect((await callback(signed("video_1", now() + 3600, "not-the-secret"))).status).toBe(401);
    expectNoWrite();
  });

  it("refuses a signature made for another video", async () => {
    expect((await callback({ ...signed("video_2"), videoResourceId: "video_1" })).status).toBe(401);
    expectNoWrite();
  });

  it("refuses an expired callback", async () => {
    expect((await callback(signed("video_1", now() - 60))).status).toBe(401);
    expectNoWrite();
  });

  it("refuses an expiry too far in the future (a forged long-lived URL)", async () => {
    expect((await callback(signed("video_1", now() + 30 * 24 * 3600))).status).toBe(401);
    expectNoWrite();
  });

  it("fails closed with no secret: even a well-formed signed callback is refused before core runs", async () => {
    const params = signed("video_1");
    mocks.env.NEXTAUTH_SECRET = undefined;
    expect((await callback(params)).status).toBe(401);
    mocks.env.NEXTAUTH_SECRET = "";
    expect((await callback(params)).status).toBe(401);
    expectNoWrite();
  });

  it("writes the transcript for a valid signed callback and fires the ready events", async () => {
    const response = await callback(signed("video_1"));
    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledWith("video_1", results, {
      transcript: expect.stringContaining("Hi"),
      srt: expect.stringContaining("Hi"),
      wordLevelSrt: expect.stringContaining("Hi"),
    });
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]!);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ data: { videoResourceId: "video_1" } }));
  });
});

describe("the provider issues signed callback URLs that the route accepts", () => {
  it("orders a transcript with a signed callback, which then writes", async () => {
    await transcriptProvider.initiateTranscription({ mediaUrl: "https://media.test/v.mp4", resourceId: "video_1" });
    const [deepgramUrl] = mocks.fetch.mock.calls[0] ?? [];
    const callbackUrl = new URL(new URL(String(deepgramUrl)).searchParams.get("callback") ?? "");
    expect(callbackUrl.pathname).toBe("/api/coursebuilder/webhook/deepgram");
    expect([...callbackUrl.searchParams.keys()]).toEqual(["videoResourceId", "exp", "sig"]);

    vi.clearAllMocks();
    const response = await POST(
      new NextRequest(callbackUrl.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ results }),
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("refuses to order a transcript with no secret, rather than issue an unsigned callback", async () => {
    mocks.env.NEXTAUTH_SECRET = undefined;
    await expect(
      transcriptProvider.initiateTranscription({ mediaUrl: "https://media.test/v.mp4", resourceId: "video_1" }),
    ).rejects.toThrow("not configured");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("the guard runs first and passes everything else through unchanged", () => {
  it("hands other webhooks and actions to core untouched, even with no secret", async () => {
    const core = vi.fn(async () => new Response("core", { status: 200 }));
    const guarded = verifyTranscriptionCallbacks(core, () => undefined);
    for (const path of [
      "/api/coursebuilder/webhook/stripe",
      "/api/coursebuilder/srt",
      "/api/coursebuilder/session",
      "/api/coursebuilder/subscribe-to-list/convertkit",
    ]) {
      const request = post(path, {});
      const response = await guarded(request);
      expect(await response.text()).toBe("core");
      expect(core).toHaveBeenLastCalledWith(request, undefined);
    }
    expect(core).toHaveBeenCalledTimes(4);
  });

  it("never calls core for a refused transcription callback", async () => {
    const core = vi.fn(async () => new Response("core"));
    const response = await verifyTranscriptionCallbacks(core, () => SECRET)(
      post("/api/coursebuilder/webhook/deepgram", { videoResourceId: "video_1" }),
    );
    expect(response.status).toBe(401);
    expect(core).not.toHaveBeenCalled();
  });

  it("recognises the Deepgram webhook the way core routes it", () => {
    expect(isTranscriptionCallback("https://b.test/api/coursebuilder/webhook/deepgram?x=1")).toBe(true);
    expect(isTranscriptionCallback("https://b.test/api/coursebuilder/webhook/Deepgram")).toBe(true);
    expect(isTranscriptionCallback("https://b.test/api/coursebuilder//webhook/deepgram")).toBe(true);
    expect(isTranscriptionCallback("https://b.test/api/coursebuilder/webhook/stripe")).toBe(false);
    expect(isTranscriptionCallback("https://b.test/api/coursebuilder/srt")).toBe(false);
    expect(isTranscriptionCallback("https://b.test/api/other/webhook/deepgram")).toBe(false);
  });
});

// TypeScript refuses this list when a package update adds or drops an action.
const actions = Object.keys({
  webhook: true,
  srt: true,
  session: true,
  "subscribe-to-list": true,
  checkout: true,
  redeem: true,
  "prices-formatted": true,
  subscriber: true,
  purchases: true,
  lookup: true,
  claimed: true,
  nameUpdate: true,
  transfer: true,
  refund: true,
  "create-magic-link": true,
} satisfies Record<CourseBuilderAction, true>);

describe("the builder answers only the CourseBuilder route it uses", () => {
  const CALLBACK = "webhook/deepgram";
  const editor = {
    session: { user: { id: "editor", email: "editor@example.test", name: "Editor", roles: [{ name: "admin" }] } },
  };
  const closed = [
    ...actions.flatMap((action) => [
      action,
      `${action}/`,
      `${action}/stripe`,
      `/${action}`,
      `${action.charAt(0).toUpperCase()}${action.slice(1)}`,
      `%${action.charCodeAt(0).toString(16)}${action.slice(1)}`,
      `${CALLBACK}/${action}`,
      `${action}?next=/api/coursebuilder/${CALLBACK}`,
    ]),
    "",
    "srt/internal",
    `${CALLBACK}/`,
    `/${CALLBACK}`,
    "webhook//deepgram",
    "webhook/Deepgram",
    "webhook/deepgra%6d",
    "webhook%2Fdeepgram",
    "future-action",
  ];
  // A right signature opens nothing else.
  const request = (method: "GET" | "POST", path: string) => {
    // As text: `searchParams` would write the slashes of a `next=` as %2F.
    const signature = new URLSearchParams(signed("video_1")).toString();
    const url = `https://builder.test/api/coursebuilder/${path}${path.includes("?") ? "&" : "?"}${signature}`;
    return new NextRequest(url, {
      method,
      ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ results }) } : {}),
    });
  };

  it.each([
    ["signed out", { session: null }],
    ["an editor", editor],
  ])("closes the others: %s", async (_, who) => {
    mocks.session.mockResolvedValue(who);
    expect(request("POST", `claimed?next=/api/coursebuilder/${CALLBACK}`).url).toContain(`=/api/coursebuilder/${CALLBACK}&`);
    const asked = [
      ...closed.flatMap((path) => [request("GET", path), request("POST", path)]),
      // The callback is a POST only.
      request("GET", CALLBACK),
    ];
    for (const one of asked) {
      const response = await (one.method === "GET" ? GET() : POST(one));
      const what = `${one.method} ${one.url}`;
      expect({ what, status: response.status, body: await response.text() }).toEqual({ what, status: 404, body: "" });
    }
    expect(mocks.session).not.toHaveBeenCalled();
    expectNoWrite();
  });

  it("logs a callback that comes in at another spelling, without its address", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const line = JSON.stringify({
      event: "transcription.callback.refused",
      reason: "other_address",
    });
    for (const path of ["webhook/Deepgram", `/${CALLBACK}`, `${CALLBACK}/`]) {
      expect((await POST(request("POST", path))).status).toBe(404);
      expect(log.mock.calls, path).toEqual([[line]]);
      log.mockClear();
    }
    // Other closed routes aren't a lost transcript.
    for (const path of ["webhook/stripe", "checkout", `srt?next=/api/coursebuilder/${CALLBACK}`]) await POST(request("POST", path));
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("answers the callback", async () => {
    const response = await POST(request("POST", CALLBACK));
    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });
});
