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

const { runBackfill, targetsFrom, muxMediaFor, orderWith, ORDER_CONCURRENCY, applyConfigFromEnv, exitCodeFor, renditionRank, summarize } = await import(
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

const ports = (
  cb: Map<string, CbVideo>,
  media: (assetId: string) => MuxMedia = () => ({ kind: "ready", mediaUrl: "https://stream.mux.com/p/low.mp4" }),
  now: (videoResourceId: string) => "ok" | "has-srt" | "gone" = () => "ok",
) => {
  const orders: string[] = [];
  let inFlight = 0;
  let peak = 0;
  return {
    orders,
    peak: () => peak,
    ports: {
      readCb: vi.fn(async () => cb),
      readMuxMedia: vi.fn(async (assetId: string) => media(assetId)),
      recheck: vi.fn(async (videoResourceId: string) => now(videoResourceId)),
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
    expect(result.targets).toHaveLength(3);
    expect(result.targets.map((t) => t.videoResource)).toEqual(["video_0", "video_1", "video_2"]);
  });

  it("one video under two parents is one target, and the duplicate is counted", () => {
    const { queue, parented } = fixture(2);
    const shared = [...parented, { videoResource: "video_0", parent: "parent_extra", muxAssetId: "asset_0" }];
    const result = targetsFrom([...queue, { cbParent: "parent_extra", durationS: 60 }], shared);
    expect(result.targets.map((t) => t.videoResource)).toEqual(["video_0", "video_1"]);
    expect(result.targets[0]?.parent).toBe("parent_0");
    expect(result.duplicates).toBe(1);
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
      mapped: 6,
      unmapped: 0,
      orderable: 4,
      seoCalls: 1,
      ordered: 0,
      minutes: { all: 6, orderable: 4, ordered: 0 },
    });
    expect(report.skipped["already-has-srt"]).toBe(1);
    expect(report.skipped["no-static-rendition"]).toBe(1);
    expect(report.lists.unorderable).toEqual([
      { videoResource: "video_0", reason: "already-has-srt" },
      { videoResource: "video_2", reason: "no-static-rendition" },
    ]);
    // No Mux read for a video that already has an SRT.
    expect(harness.ports.readMuxMedia).not.toHaveBeenCalledWith("asset_0");
  });

  it("lists every video it can't order with its reason, and counts each reason", async () => {
    const { queue, parented } = fixture(7);
    const cb = cbFor(7, (i) => [{ live: false }, { linked: false }, { muxAssetId: null }, {}, {}, {}, {}][i] ?? {});
    const kinds: Record<string, MuxMedia> = {
      asset_3: { kind: "not-ready" },
      asset_4: { kind: "no-public-playback" },
      asset_5: { kind: "no-static-rendition" },
    };
    const harness = ports(cb, (assetId) => kinds[assetId] ?? { kind: "ready", mediaUrl: `https://stream.mux.com/${assetId}/audio.m4a` });
    const report = await runBackfill(queue, parented, harness.ports, { apply: false });
    expect(report.lists.unorderable).toEqual([
      { videoResource: "video_0", reason: "video-missing" },
      { videoResource: "video_1", reason: "not-linked" },
      { videoResource: "video_2", reason: "no-mux-asset" },
      { videoResource: "video_3", reason: "mux-not-ready" },
      { videoResource: "video_4", reason: "no-public-playback" },
      { videoResource: "video_5", reason: "no-static-rendition" },
    ]);
    expect(report.skipped).toMatchObject({
      "video-missing": 1,
      "not-linked": 1,
      "no-mux-asset": 1,
      "mux-not-ready": 1,
      "no-public-playback": 1,
      "no-static-rendition": 1,
    });
    expect(report.orderable).toBe(1);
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
    // A failed order makes the script exit non-zero.
    expect(exitCodeFor(report)).toBe(1);
  });

  it("exits zero when every order went through", async () => {
    const { queue, parented } = fixture(2);
    const report = await runBackfill(queue, parented, ports(cbFor(2)).ports, { apply: true });
    expect(exitCodeFor(report)).toBe(0);
  });

  it("re-reads each video right before its order, and skips one that gained an SRT or went away", async () => {
    const { queue, parented } = fixture(4);
    const harness = ports(cbFor(4), undefined, (id) => (id === "video_1" ? "has-srt" : id === "video_2" ? "gone" : "ok"));
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(harness.ports.recheck).toHaveBeenCalledTimes(4);
    expect(harness.orders.sort()).toEqual(["video_0", "video_3"]);
    expect(report.ordered).toBe(2);
    expect(report.skipped["already-has-srt"]).toBe(1);
    expect(report.skipped["video-missing"]).toBe(1);
    expect(report.lists.unorderable).toEqual(
      expect.arrayContaining([
        { videoResource: "video_1", reason: "already-has-srt" },
        { videoResource: "video_2", reason: "video-missing" },
      ]),
    );
    expect(report.orderFailed).toBe(0);
  });

  it("a recheck that fails counts as a failed order, never an order", async () => {
    const { queue, parented } = fixture(2);
    const harness = ports(cbFor(2));
    harness.ports.recheck.mockImplementationOnce(async () => {
      throw new Error("db down");
    });
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(harness.orders).toHaveLength(1);
    expect(report.orderFailed).toBe(1);
  });

  it("the dry run never rechecks", async () => {
    const { queue, parented } = fixture(2);
    const harness = ports(cbFor(2));
    await runBackfill(queue, parented, harness.ports, { apply: false });
    expect(harness.ports.recheck).not.toHaveBeenCalled();
  });
});

describe("one order per video", () => {
  it("orders a video under two parents once, and the summary counts the duplicate", async () => {
    const { queue, parented } = fixture(2);
    const shared = [...parented, { videoResource: "video_0", parent: "parent_extra", muxAssetId: "asset_0" }];
    const harness = ports(cbFor(2));
    const report = await runBackfill([...queue, { cbParent: "parent_extra", durationS: 60 }], shared, harness.ports, { apply: true });
    expect(harness.orders.sort()).toEqual(["video_0", "video_1"]);
    expect(report).toMatchObject({ rows: 3, mapped: 2, duplicates: 1, ordered: 2 });
    expect(summarize(report)).toMatchObject({ duplicates: 1 });
  });

  it("orders a video whose only rendition is resolution-named", async () => {
    const { queue, parented } = fixture(1);
    const harness = ports(cbFor(1), () => muxMediaFor({ status: "ready", playback_ids: [{ id: "pub", policy: "public" }], static_renditions: { status: "ready", files: [{ name: "720p.mp4" }] } }));
    const report = await runBackfill(queue, parented, harness.ports, { apply: true });
    expect(report.ordered).toBe(1);
    expect(harness.ports.orderTranscript).toHaveBeenCalledWith("video_0", "https://stream.mux.com/pub/720p.mp4");
  });
});

describe("apply preflight", () => {
  const full = { DEEPGRAM_API_KEY: "dg", COURSEBUILDER_URL: "https://builder.test", NEXTAUTH_SECRET: "s" };

  it("returns the config when every variable is set", () => {
    expect(applyConfigFromEnv(full)).toEqual({ apiKey: "dg", coursebuilderUrl: "https://builder.test", callbackSecret: "s" });
  });

  it("names every missing or blank variable", () => {
    expect(() => applyConfigFromEnv({ ...full, NEXTAUTH_SECRET: " " })).toThrow(/NEXTAUTH_SECRET/);
    expect(() => applyConfigFromEnv({ DEEPGRAM_API_KEY: "dg" })).toThrow(/COURSEBUILDER_URL, NEXTAUTH_SECRET/);
  });

  it("refuses anything but the builder's bare https origin", () => {
    for (const bad of [
      "https://",
      "http://builder.test",
      "builder.test",
      "https://user:pw@builder.test",
      "https://builder.test/api",
      "https://builder.test/?x=1",
      "https://builder.test/#x",
    ]) {
      expect(() => applyConfigFromEnv({ ...full, COURSEBUILDER_URL: bad }), bad).toThrow(/COURSEBUILDER_URL.*nothing was read or ordered/);
    }
  });

  it("accepts the origin with or without a trailing slash, and returns the origin", () => {
    expect(applyConfigFromEnv({ ...full, COURSEBUILDER_URL: "https://builder.test/" }).coursebuilderUrl).toBe("https://builder.test");
    expect(applyConfigFromEnv({ ...full, COURSEBUILDER_URL: "https://builder.test:8443" }).coursebuilderUrl).toBe("https://builder.test:8443");
  });

  it("the script checks it before reading anything", () => {
    const script = source("scripts/captions-deepgram-backfill.ts");
    const main = script.slice(script.indexOf("async function main"));
    expect(main.indexOf("applyConfigFromEnv(process.env)")).toBeGreaterThan(-1);
    expect(main.indexOf("applyConfigFromEnv(process.env)")).toBeLessThan(main.indexOf("runBackfill("));
    expect(main).toContain("process.exitCode = exitCodeFor(report)");
  });

  it("the script opens --out (wx, 0600) before anything is read or ordered", () => {
    const script = source("scripts/captions-deepgram-backfill.ts");
    const main = script.slice(script.indexOf("async function main"));
    const open = main.indexOf("openSync(values.out, 'wx', 0o600)");
    expect(open).toBeGreaterThan(-1);
    expect(open).toBeLessThan(main.indexOf("runBackfill("));
    expect(main).not.toMatch(/writeFileSync\(values\.out/);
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

  it("accepts Mux's resolution-named renditions, smallest first", () => {
    const files = (...names: string[]) => ({ static_renditions: { status: "ready", files: names.map((name) => ({ name })) } });
    const url = (name: string) => ({ kind: "ready", mediaUrl: `https://stream.mux.com/pub/${name}` });
    expect(muxMediaFor(asset(files("720p.mp4")))).toEqual(url("720p.mp4"));
    expect(muxMediaFor(asset(files("1080p.mp4", "2160p.mp4", "270p.mp4", "720p.mp4")))).toEqual(url("270p.mp4"));
    // audio first, then resolutions, then the legacy names.
    expect(muxMediaFor(asset(files("low.mp4", "480p.mp4", "audio.m4a")))).toEqual(url("audio.m4a"));
    expect(muxMediaFor(asset(files("low.mp4", "highest.mp4", "1440p.mp4")))).toEqual(url("1440p.mp4"));
    // Anything that isn't .m4a or .mp4 is never picked.
    expect(muxMediaFor(asset(files("thumbnail.jpg", "captions.vtt")))).toEqual({ kind: "no-static-rendition" });
    expect(muxMediaFor(asset(files("thumbnail.jpg", "custom.mp4")))).toEqual(url("custom.mp4"));
  });

  it("ranks renditions: audio, resolutions by height, legacy names, other mp4/m4a, nothing else", () => {
    const names = ["highest.mp4", "2160p.mp4", "low.mp4", "360p.mp4", "audio.m4a", "other.m4a", "270p.mp4", "capped-1080p.mp4"];
    const ranked = names
      .map((name) => ({ name, rank: renditionRank(name) }))
      .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99))
      .map((r) => r.name);
    expect(ranked).toEqual(["audio.m4a", "270p.mp4", "360p.mp4", "2160p.mp4", "low.mp4", "capped-1080p.mp4", "highest.mp4", "other.m4a"]);
    expect(renditionRank("poster.png")).toBeNull();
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
