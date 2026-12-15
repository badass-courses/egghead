import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Captions backfill (re-transcribe captionless published videos). Dry run
 * orders nothing; a video that already has an SRT is never ordered; at most
 * five orders are in flight and --limit caps a batch; each order goes through
 * the builder's own Deepgram provider with the signed callback.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/env.mjs", () => ({
  env: { DEEPGRAM_API_KEY: "dg-test", COURSEBUILDER_URL: "https://builder.test", NEXTAUTH_SECRET: "test-secret" },
}));

const { runBackfill, targetsFrom, muxMediaFor, orderWith, ORDER_CONCURRENCY } = await import(
  "../../src/lib/captions/deepgram-backfill"
);
const { deepgramTranscriptProvider } = await import("../../src/coursebuilder/deepgram-transcript-provider");
const { transcriptProvider } = await import("../../src/coursebuilder/transcript-provider");
const signature = await import("../../src/coursebuilder/transcription-callback-signature");
const signing = await import("../../src/coursebuilder/transcription-callback-signing");
const { verifyTranscriptionCallback } = signature;
const source = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");

type CbVideo = Awaited<ReturnType<Parameters<typeof runBackfill>[2]["readCb"]>> extends Map<string, infer V> ? V : never;
type MuxMedia = Awaited<ReturnType<Parameters<typeof runBackfill>[2]["readMuxMedia"]>>;

const live = (over: Partial<CbVideo> = {}): CbVideo => ({
  live: true,
  linked: true,
  hasSrt: false,
  muxAssetId: "asset",
  parentHasDescription: true,
  ...over,
});

/** n queue rows (parent_i, 60 s each) and their parent-to-video map. */
const fixture = (n: number) => ({
  queue: Array.from({ length: n }, (_, i) => ({ cbParent: `parent_${i}`, cbType: "lesson", durationS: 60, railsLessonId: i })),
  parented: Array.from({ length: n }, (_, i) => ({ videoResource: `video_${i}`, parent: `parent_${i}`, muxAssetId: `asset_${i}` })),
});

const ports = (cb: Map<string, CbVideo>, media: (assetId: string) => MuxMedia = () => ({ kind: "ready", mediaUrl: "https://stream.mux.com/p/low.mp4" })) => {
  const orders: string[] = [];
  let inFlight = 0;
  let peak = 0;
  return {
    orders,
    peak: () => peak,
    ports: {
      readCb: vi.fn(async () => cb),
      readMuxMedia: vi.fn(async (assetId: string) => media(assetId)),
      orderTranscript: vi.fn(async (videoResourceId: string) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        orders.push(videoResourceId);
      }),
    },
  };
};

const cbFor = (n: number, over: (i: number) => Partial<CbVideo> = () => ({})) =>
  new Map(Array.from({ length: n }, (_, i) => [`video_${i}`, live({ muxAssetId: `asset_${i}`, ...over(i) })] as const));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the signer split keeps the app's import path", () => {
  it("the app path stays behind server-only and hands out the very same functions", () => {
    expect(source("src/coursebuilder/transcription-callback-signature.ts").startsWith("import 'server-only'\n")).toBe(true);
    expect(source("src/coursebuilder/transcription-callback-signing.ts")).not.toMatch(/server-only['"]/);
    for (const name of [
      "signTranscriptionCallback",
      "verifyTranscriptionCallback",
      "signedTranscriptionCallbackUrl",
      "TRANSCRIPTION_CALLBACK_TTL_SECONDS",
      "TRANSCRIPTION_CALLBACK_SKEW_SECONDS",
    ] as const) {
      expect(signature[name], name).toBe(signing[name]);
    }
  });

  it("app code still imports the signer from the server-only path", () => {
    expect(source("src/coursebuilder/transcription-callback-guard.ts")).toContain("from './transcription-callback-signature'");
    expect(source("src/inngest/inngest.server.ts")).toContain("from '@/coursebuilder/transcription-callback-signature'");
    // Only the backfill's shared factory uses the plain module.
    expect(source("src/coursebuilder/deepgram-transcript-provider.ts")).toContain("from './transcription-callback-signing'");
  });
});

describe("inputs", () => {
  it("maps queue rows to their video resources by parent, counting the unmapped", () => {
    const { queue, parented } = fixture(3);
    const result = targetsFrom([...queue, { cbParent: "orphan", durationS: 10 }], parented);
    expect(result.rows).toBe(4);
    expect(result.unmapped).toBe(1);
    expect(result.targets.map((t) => t.videoResource)).toEqual(["video_0", "video_1", "video_2"]);
  });

  it("refuses a malformed ids file", () => {
    expect(() => targetsFrom([{ cbParent: "" }], [])).toThrow();
  });
});

describe("dry run", () => {
  it("orders nothing and counts renditions, existing SRTs, minutes and SEO calls", async () => {
    const { queue, parented } = fixture(6);
    const cb = cbFor(6, (i) => (i === 0 ? { hasSrt: true } : i === 1 ? { parentHasDescription: false } : {}));
    const harness = ports(cb, (assetId) =>
      assetId === "asset_2" ? { kind: "no-static-rendition" } : { kind: "ready", mediaUrl: `https://stream.mux.com/${assetId}/low.mp4` },
    );
    const report = await runBackfill(queue, parented, harness.ports, { apply: false });
    expect(harness.ports.orderTranscript).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      mode: "dry-run",
      rows: 6,
      unmapped: 0,
      orderable: 4,
      seoCalls: 1,
      ordered: 0,
      minutes: { all: 6, orderable: 4, ordered: 0 },
    });
    expect(report.skipped["already-has-srt"]).toBe(1);
    expect(report.skipped["no-static-rendition"]).toBe(1);
    expect(report.lists.noStaticRendition).toEqual(["video_2"]);
    // No Mux read for a video that already has an SRT.
    expect(harness.ports.readMuxMedia).not.toHaveBeenCalledWith("asset_0");
  });

  it("counts missing, unlinked and asset-less videos without ordering them", async () => {
    const { queue, parented } = fixture(4);
    const cb = cbFor(4, (i) => [{ live: false }, { linked: false }, { muxAssetId: null }, {}][i] ?? {});
    const harness = ports(cb);
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(report.skipped).toMatchObject({ "video-missing": 1, "not-linked": 1, "no-mux-asset": 1 });
    expect(harness.orders).toEqual(["video_3"]);
  });
});

describe("apply", () => {
  it("never orders a video that already has fields.srt", async () => {
    const { queue, parented } = fixture(5);
    const harness = ports(cbFor(5, (i) => ({ hasSrt: i % 2 === 0 })));
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(harness.orders.sort()).toEqual(["video_1", "video_3"]);
    expect(report.skipped["already-has-srt"]).toBe(3);
  });

  it("keeps at most five orders in flight", async () => {
    const { queue, parented } = fixture(23);
    const harness = ports(cbFor(23));
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(report.ordered).toBe(23);
    expect(harness.peak()).toBe(ORDER_CONCURRENCY);
    expect(ORDER_CONCURRENCY).toBe(5);
  });

  it("--limit orders only the first N orderable videos", async () => {
    const { queue, parented } = fixture(10);
    const harness = ports(cbFor(10, (i) => (i === 0 ? { hasSrt: true } : {})));
    const report = await runBackfill(queue, parented, harness.ports, { apply: true, limit: 3 });
    expect(harness.orders.sort()).toEqual(["video_1", "video_2", "video_3"]);
    expect(report).toMatchObject({ ordered: 3, orderable: 9, limit: 3, minutes: { ordered: 3 } });
  });

  it("refuses a limit that isn't a positive whole number", async () => {
    const { queue, parented } = fixture(2);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await expect(runBackfill(queue, parented, ports(cbFor(2)).ports, { apply: true, limit })).rejects.toThrow();
    }
  });

  it("counts and lists a refused order, and carries on with the rest", async () => {
    const { queue, parented } = fixture(3);
    const harness = ports(cbFor(3));
    harness.ports.orderTranscript.mockImplementationOnce(async () => {
      throw new Error("refused");
    });
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(report.orderFailed).toBe(1);
    expect(report.ordered).toBe(2);
    expect(report.lists.orderFailed).toHaveLength(1);
  });
});

describe("Mux media", () => {
  const asset = (over: Record<string, unknown>) => ({
    status: "ready",
    playback_ids: [{ id: "pub", policy: "public" }],
    ...over,
  });

  it("prefers the smallest ready rendition, in either static rendition shape", () => {
    expect(
      muxMediaFor(asset({ static_renditions: { files: [{ name: "highest.mp4", status: "ready" }, { name: "audio.m4a", status: "ready" }] } })),
    ).toEqual({ kind: "ready", mediaUrl: "https://stream.mux.com/pub/audio.m4a" });
    expect(
      muxMediaFor(asset({ static_renditions: { status: "ready", files: [{ name: "high.mp4" }, { name: "low.mp4" }] } })),
    ).toEqual({ kind: "ready", mediaUrl: "https://stream.mux.com/pub/low.mp4" });
  });

  it("reports why there is no media URL", () => {
    expect(muxMediaFor(asset({ static_renditions: null }))).toEqual({ kind: "no-static-rendition" });
    expect(muxMediaFor(asset({ static_renditions: { status: "disabled" } }))).toEqual({ kind: "no-static-rendition" });
    expect(muxMediaFor(asset({ static_renditions: { files: [{ name: "low.mp4", status: "errored" }] } }))).toEqual({
      kind: "no-static-rendition",
    });
    expect(muxMediaFor(asset({ static_renditions: { status: "preparing", files: [] } }))).toEqual({ kind: "not-ready" });
    expect(muxMediaFor(asset({ status: "preparing" }))).toEqual({ kind: "not-ready" });
    expect(
      muxMediaFor(asset({ playback_ids: [{ id: "s", policy: "signed" }], static_renditions: { status: "ready", files: [{ name: "low.mp4" }] } })),
    ).toEqual({ kind: "no-public-playback" });
  });
});

describe("orders go through the builder's own provider with the signed callback", () => {
  const stubDeepgram = (body: unknown) => {
    const calls: { url: URL; body: unknown; auth: string | null }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        calls.push({ url, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    return calls;
  };

  it("sends Deepgram the media URL and a callback the builder's webhook will accept", async () => {
    const calls = stubDeepgram({ request_id: "req-1" });
    const order = orderWith(
      deepgramTranscriptProvider({ apiKey: "dg-test", coursebuilderUrl: "https://builder.test", getCallbackSecret: () => "test-secret" }),
    );
    await order("video_7", "https://stream.mux.com/pub/audio.m4a");
    const [call] = calls;
    expect(call?.url.origin + (call?.url.pathname ?? "")).toBe("https://api.deepgram.com/v1/listen");
    expect(call?.auth).toBe("Token dg-test");
    expect(call?.body).toEqual({ url: "https://stream.mux.com/pub/audio.m4a" });
    const callback = new URL(call?.url.searchParams.get("callback") ?? "");
    expect(callback.origin + callback.pathname).toBe("https://builder.test/api/coursebuilder/webhook/deepgram");
    expect(callback.searchParams.get("videoResourceId")).toBe("video_7");
    expect(
      verifyTranscriptionCallback("test-secret", "video_7", callback.searchParams.get("sig"), callback.searchParams.get("exp")),
    ).toBe(true);
    expect(
      verifyTranscriptionCallback("test-secret", "video_8", callback.searchParams.get("sig"), callback.searchParams.get("exp")),
    ).toBe(false);
  });

  it("orders exactly as the app does: same callback base and model", async () => {
    expect(transcriptProvider.callbackUrl).toBe("https://builder.test/api/coursebuilder/webhook/deepgram");
    const calls = stubDeepgram({ request_id: "req-2" });
    await transcriptProvider.initiateTranscription({ mediaUrl: "https://m.test/a.m4a", resourceId: "video_1" });
    await orderWith(
      deepgramTranscriptProvider({ apiKey: "dg-test", coursebuilderUrl: "https://builder.test", getCallbackSecret: () => "test-secret" }),
    )("video_1", "https://m.test/a.m4a");
    const [app, script] = calls.map((c) => {
      const params = new URLSearchParams(c.url.searchParams);
      params.delete("callback");
      return params.toString();
    });
    expect(script).toBe(app);
    expect(new URLSearchParams(app).get("model")).toBe("whisper-large");
  });

  it("treats a Deepgram answer without a request id as a refusal", async () => {
    stubDeepgram({ err_code: "INSUFFICIENT_PERMISSIONS" });
    const order = orderWith(
      deepgramTranscriptProvider({ apiKey: "dg-test", coursebuilderUrl: "https://builder.test", getCallbackSecret: () => "test-secret" }),
    );
    await expect(order("video_1", "https://m.test/a.m4a")).rejects.toThrow("did not accept");
  });

  it("never orders with no callback secret", async () => {
    stubDeepgram({ request_id: "req-3" });
    const order = orderWith(
      deepgramTranscriptProvider({ apiKey: "dg-test", coursebuilderUrl: "https://builder.test", getCallbackSecret: () => undefined }),
    );
    await expect(order("video_1", "https://m.test/a.m4a")).rejects.toThrow();
  });
});
