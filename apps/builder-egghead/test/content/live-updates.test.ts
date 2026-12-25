import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RESOURCE_CHAT_REQUEST_EVENT } from "@coursebuilder/core/events/resource-chat";
import { courseBuilderCoreFunctions } from "@coursebuilder/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The live-update service has shut down. Every video job announces its result
 * over it, and an announcement that throws fails the job: a new video used to
 * stop before its transcript was ordered.
 */

const h = vi.hoisted(() => ({ context: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({ courseBuilderAdapter: {}, db: {} }));
vi.mock("@/server/auth", () => ({ getSdkAuthConfig: () => ({}) }));
vi.mock("@/coursebuilder/slack-provider", () => ({ slackProvider: {} }));
vi.mock("@/env.mjs", () => ({
  env: {
    NODE_ENV: "test",
    INNGEST_APP_NAME: "builder",
    NEXTAUTH_SECRET: "test",
    NEXT_PUBLIC_URL: "https://builder.test",
    DEEPGRAM_API_KEY: "test",
  },
}));
// Keep the context the app gives every job, so these tests run on its wiring.
vi.mock("@coursebuilder/server/create-inngest-middleware", async (original) => {
  const actual =
    await original<typeof import("@coursebuilder/server/create-inngest-middleware")>();
  return {
    ...actual,
    createInngestMiddleware: (context: Parameters<typeof actual.createInngestMiddleware>[0]) => {
      Object.assign(h.context, context);
      return actual.createInngestMiddleware(context);
    },
  };
});

await import("@/inngest/inngest.server");
const { builderCoreFunctions, LIVE_UPDATE_ONLY_FUNCTION_IDS } = await import(
  "@/inngest/core-functions"
);
const { imageResourceCreated } = await import(
  "@/inngest/functions/cloudinary/image-resource-created"
);
const { videoResourceAttached, videoResourceDetached } = await import(
  "@/inngest/functions/video-resource-attached"
);
const { videoRefetchInterval } = await import("@/utils/video-refetch-interval");

// None of these jobs has a reason to call out in these cases.
const fetchMock = vi.fn(async () => {
  throw new TypeError("fetch failed");
});
beforeEach(() => vi.stubGlobal("fetch", fetchMock.mockClear()));
afterEach(() => vi.unstubAllGlobals());

const video = {
  id: "video_1",
  type: "videoResource",
  transcript: "words",
  muxPlaybackId: "playback",
  // A Mux asset id keeps the upload job from calling Mux.
  fields: { muxAssetId: "asset" },
};
const adapter = {
  createContentResource: vi.fn(async () => video),
  getVideoResource: vi.fn(async () => video),
  getContentResource: vi.fn(async () => ({ id: "post_1", type: "post", resources: [] })),
  addResourceToResource: vi.fn(async () => ({})),
  updateContentResourceFields: vi.fn(async (_: { fields: Record<string, unknown> }) => ({})),
};

const coreHandler = (id: string): unknown =>
  builderCoreFunctions.find(({ config }) => config.id === id)?.handler;
const muxEvent = { muxWebhookEvent: { data: { id: "asset", passthrough: "video_1" } } };
const attachment = { postId: "post_1", videoResourceId: "video_1" };
const jobs = {
  "video-uploaded": {
    handler: coreHandler("video-uploaded"),
    data: {
      fileName: "video_1",
      originalMediaUrl: "https://files.test/v.mp4",
      parentResourceId: "post_1",
      fileKey: "key",
    },
    announces: "announce video resource created",
    // Orders the transcript, and cleans up the uploaded file.
    events: ["video-resource/created", "video/status-check"],
  },
  "mux-video-asset-ready": {
    handler: coreHandler("mux-video-asset-ready"),
    data: muxEvent,
    announces: "announce asset ready",
    events: [],
  },
  "mux-video-asset-error": {
    handler: coreHandler("mux-video-asset-error"),
    data: muxEvent,
    announces: "announce asset errored",
    events: [],
  },
  "transcript-ready-event": {
    handler: coreHandler("transcript-ready-event"),
    data: { videoResourceId: "video_1" },
    announces: "send the transcript to the party",
    events: [],
  },
  "image-resource-created": {
    handler: Reflect.get(imageResourceCreated, "fn"),
    data: { resourceId: "image_1" },
    announces: "announce asset created",
    events: [],
  },
  "video-resource-attached": {
    handler: Reflect.get(videoResourceAttached, "fn"),
    data: attachment,
    announces: "announce video asset attached",
    events: [],
  },
  "video-resource-detached": {
    handler: Reflect.get(videoResourceDetached, "fn"),
    data: attachment,
    announces: "announce video asset detached",
    events: [],
  },
};

async function run(name: keyof typeof jobs) {
  const { handler, data } = jobs[name];
  if (typeof handler !== "function") throw new Error(`No ${name} job`);
  const steps: string[] = [];
  const events: string[] = [];
  const step = {
    run: async (id: string, work: () => unknown) => {
      const result = await work();
      steps.push(id);
      return result;
    },
    sendEvent: async (_id: string, event: { name: string }) => {
      events.push(event.name);
    },
  };
  await Reflect.apply(handler, undefined, [
    { ...h.context, event: { data, user: { id: "user_1" } }, step, db: adapter },
  ]);
  return { steps, events };
}

const names = Object.keys(jobs).filter((name): name is keyof typeof jobs => name in jobs);

describe("jobs that announce their result", () => {
  it.each(names)("%s finishes and calls nobody", async (name) => {
    const { steps, events } = await run(name);
    expect(steps).toContain(jobs[name].announces);
    expect(events).toEqual(jobs[name].events);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["video-uploaded", adapter.createContentResource],
    ["mux-video-asset-ready", adapter.updateContentResourceFields],
    ["mux-video-asset-error", adapter.updateContentResourceFields],
    ["transcript-ready-event", adapter.getVideoResource],
  ] as const)("%s still fails when its own work fails", async (name, work) => {
    work.mockRejectedValueOnce(new Error("database down"));
    await expect(run(name)).rejects.toThrow("database down");
  });
});

describe("jobs whose only result was a live update", () => {
  const listening = (fns: readonly { config: { id: string }; trigger: unknown }[]) =>
    fns
      .filter(({ trigger }) => JSON.stringify(trigger).includes(RESOURCE_CHAT_REQUEST_EVENT))
      .map(({ config }) => config.id);

  it("are not registered, so a finished transcript starts no AI job", () => {
    const ids = builderCoreFunctions.map(({ config }) => config.id);
    for (const id of LIVE_UPDATE_ONLY_FUNCTION_IDS) {
      // A package bump that renames one must fail here, not run it again.
      expect(courseBuilderCoreFunctions.map(({ config }) => config.id)).toContain(id);
      expect(ids).not.toContain(id);
    }
    expect(listening(courseBuilderCoreFunctions)).toEqual(["resource-chat"]);
    expect(listening(builderCoreFunctions)).toEqual([]);
  });
});

describe("the builder has no live-update client", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const matching = (pattern: RegExp) =>
    readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
      (file) => /\.(ts|tsx|mjs)$/.test(file) && pattern.test(readFileSync(src + file, "utf8")),
    );

  it("opens no socket and reads no address", () => {
    expect(matching(/partysocket|y-partykit|use-socket|useSocket|PARTY_?KIT_/)).toEqual([]);
    expect(matching(/(hostUrl|partykitUrl)=(?!"")/)).toEqual([]);
    expect(matching(/\bPartykitProvider|\bOpenAIProvider/)).toEqual([]);
  });

  it("offers no AI assistant, whose answers came over it", () => {
    expect(matching(/id: ["']assistant["']|ResourceChatAssistant/)).toEqual([]);
  });
});

describe("a video that is still processing", () => {
  it.each([
    ["no video", null, undefined, false],
    ["no row yet", "video_1", null, 5000],
    ["processing", "video_1", { state: "processing" }, 5000],
    ["ready", "video_1", { state: "ready" }, false],
    ["errored", "video_1", { state: "errored" }, false],
  ])("asks again until it settles: %s", (_, id, row, expected) => {
    expect(videoRefetchInterval(id, row)).toBe(expected);
  });
});
