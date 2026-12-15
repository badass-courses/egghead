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
  updateFields: vi.fn(),
  send: vi.fn(),
  fetch: vi.fn(),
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
vi.mock("@/db", () => ({
  courseBuilderAdapter: {
    getContentResource: mocks.getContentResource,
    createContentResource: mocks.createContentResource,
    addResourceToResource: mocks.addResourceToResource,
    updateContentResourceFields: mocks.updateFields,
  },
  db: {},
}));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/server/auth", () => ({
  getServerAuthSession: async () => ({ session: null }),
  getSdkAuthConfig: () => ({}),
}));
vi.mock("@/coursebuilder/email-provider", () => ({
  emailProvider: { id: "email-test", name: "Email", type: "email", options: {} },
}));
vi.mock("@/coursebuilder/openai-provider", () => ({
  openaiProvider: { id: "openai-test", name: "OpenAI", type: "llm", options: {} },
}));
vi.mock("@/coursebuilder/stripe-provider", () => ({
  stripeProvider: { id: "stripe-test", name: "Stripe", type: "payment", options: {} },
}));

import { POST } from "../../src/app/api/coursebuilder/[...nextCourseBuilder]/route";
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
  expect(mocks.updateFields).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.NEXTAUTH_SECRET = SECRET;
  mocks.getContentResource.mockImplementation(async (id: string) =>
    id === "video_1" ? { id, type: "videoResource", createdById: "uploader", fields: {} } : null,
  );
  mocks.send.mockResolvedValue({ ids: [] });
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ request_id: "dg" }), { status: 200 }));
  vi.stubGlobal("fetch", mocks.fetch);
});

describe("transcription callbacks must be signed (sec-20261214-049)", () => {
  it("refuses an unsigned callback with 401 and writes nothing", async () => {
    expect((await callback({ videoResourceId: "video_1" })).status).toBe(401);
    expectNoWrite();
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
    expect(mocks.updateFields).toHaveBeenCalledWith(
      expect.objectContaining({ id: "video_1", fields: expect.objectContaining({ srt: expect.any(String) }) }),
    );
    expect(mocks.createContentResource).toHaveBeenCalledWith(
      expect.objectContaining({ id: "raw-transcript-video_1", createdById: "uploader" }),
    );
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
    expect(mocks.updateFields).toHaveBeenCalledTimes(1);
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

  it("a non-transcription webhook through the real route reaches core, not the guard", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await POST(post("/api/coursebuilder/webhook/stripe", {}));
    expect(await response.text()).not.toContain("invalid transcription callback");
    expect(errors.mock.calls.some(([line]) => String(line).includes("transcription.callback.refused"))).toBe(false);
    errors.mockRestore();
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
