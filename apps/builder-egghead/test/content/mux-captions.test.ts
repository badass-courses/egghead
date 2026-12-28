import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VIDEO_SRT_READY_EVENT } from "@coursebuilder/core/events/video";
import { courseBuilderCoreFunctions } from "@coursebuilder/server";
import { addSrtToMuxAssetHandler } from "@coursebuilder/video-processing/functions/add-srt-to-mux-asset";

/**
 * Mux captions (G1). CourseBuilder's caption step sends Mux to a route that is
 * closed on the builder, and deletes the old captions before adding the new
 * track. The builder replaces it with a signed caption route and an
 * add-then-delete Inngest function.
 */

const SECRET = "test-secret-for-captions";
const SITE = "https://builder.test";

const h = vi.hoisted(() => ({
  rows: [] as { id: string; type: string; deletedAt: Date | null; fields: Record<string, unknown> }[],
  whereSql: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/env.mjs", () => ({ env: { NEXTAUTH_SECRET: "test-secret-for-captions", NEXT_PUBLIC_URL: "https://builder.test" } }));
vi.mock("@/inngest/inngest.server", () => ({
  inngest: {
    createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({ config, trigger, handler }),
  },
}));
vi.mock("@/db", () => ({
  db: {
    query: {
      contentResource: {
        // Renders the real WHERE and answers it the way MySQL would for the
        // one shape the module may use: exact id, exact type, not deleted.
        findFirst: async ({ where }: { where: SQL }) => {
          const rendered = new MySqlDialect().sqlToQuery(where);
          const { params } = rendered;
          // Drop the table qualifier: its name carries an env-driven prefix.
          const sql = rendered.sql.replace(/`[^`]*`\./g, "");
          h.whereSql.push(rendered.sql);
          const exact = "(`id` = ? and `type` = ? and `deletedAt` is null)";
          if (sql !== exact) throw new Error(`unexpected lookup: ${sql}`);
          const [id, type] = params;
          const row = h.rows.find((r) => r.id === id && r.type === type && r.deletedAt === null);
          return row ? { fields: row.fields } : undefined;
        },
      },
    },
  },
}));

const { signMuxCaptions, verifyMuxCaptions, signedMuxCaptionsUrl, MUX_CAPTIONS_TTL_SECONDS } = await import(
  "../../src/server/mux-captions-signature"
);
const { serveMuxCaptions, findVideoSrt } = await import("../../src/server/mux-captions");
const { signTranscriptionCallback } = await import("../../src/coursebuilder/transcription-callback-signature");
const { builderCoreFunctions, LIVE_UPDATE_ONLY_FUNCTION_IDS, REPLACED_CORE_FUNCTION_IDS } = await import("../../src/inngest/core-functions");
const captions = await import("../../src/inngest/functions/mux-captions");
const { decideAccess } = await import("../../src/server/access-policy");
// Called inside tests only, so this file still loads against older code.
const muxTracks = await import("../../src/server/mux-tracks");

const NOW = 1_800_000_000;
const SRT = "1\n00:00:00,000 --> 00:00:01,000\nhello\n";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
/** Every event a function listens for; a trigger may be one object or an array. */
const triggerEvents = (fn: unknown): unknown[] => {
  const trigger = isRecord(fn) ? fn.trigger : undefined;
  const triggers: unknown[] = Array.isArray(trigger) ? trigger : [trigger];
  return triggers.flatMap((t) => (isRecord(t) && "event" in t ? [t.event] : []));
};
const configId = (fn: unknown) => {
  const config = isRecord(fn) ? fn.config : undefined;
  return isRecord(config) ? config.id : undefined;
};

const urlFor = (id: string, exp: number, sig: string) =>
  `${SITE}/api/mux/captions?${new URLSearchParams({ videoResourceId: id, exp: String(exp), sig })}`;

beforeEach(() => {
  h.rows = [
    { id: "video_live", type: "videoResource", deletedAt: null, fields: { srt: SRT, muxAssetId: "asset_1" } },
    { id: "video_gone", type: "videoResource", deletedAt: new Date(0), fields: { srt: SRT } },
    { id: "video_no_srt", type: "videoResource", deletedAt: null, fields: {} },
    { id: "post_draft", type: "post", deletedAt: null, fields: { state: "draft", slug: "video_live", srt: SRT } },
  ];
  h.whereSql = [];
});

describe("caption URL signature", () => {
  const exp = NOW + MUX_CAPTIONS_TTL_SECONDS;
  const sig = signMuxCaptions(SECRET, "video_live", exp);

  it("accepts its own signature, inside the hour", () => {
    expect(verifyMuxCaptions(SECRET, "video_live", sig, String(exp), NOW)).toBe(true);
    expect(verifyMuxCaptions(SECRET, "video_live", sig, String(exp), exp)).toBe(true);
  });

  it("refuses a bad, expired, too-distant, other-id, other-secret or transcription signature", () => {
    expect(verifyMuxCaptions(SECRET, "video_live", `${sig.slice(0, -1)}0`, String(exp), NOW)).toBe(false);
    expect(verifyMuxCaptions(SECRET, "video_live", sig, String(exp), exp + 1)).toBe(false);
    const far = NOW + 2 * MUX_CAPTIONS_TTL_SECONDS;
    expect(verifyMuxCaptions(SECRET, "video_live", signMuxCaptions(SECRET, "video_live", far), String(far), NOW)).toBe(false);
    expect(verifyMuxCaptions(SECRET, "video_other", sig, String(exp), NOW)).toBe(false);
    expect(verifyMuxCaptions("another-secret", "video_live", sig, String(exp), NOW)).toBe(false);
    expect(verifyMuxCaptions(undefined, "video_live", sig, String(exp), NOW)).toBe(false);
    const transcription = signTranscriptionCallback(SECRET, "video_live", exp);
    expect(verifyMuxCaptions(SECRET, "video_live", transcription, String(exp), NOW)).toBe(false);
    for (const badExp of [null, "", "12.5", "-1", "1e9", "9999999999999"]) {
      expect(verifyMuxCaptions(SECRET, "video_live", sig, badExp, NOW)).toBe(false);
    }
  });

  it("never issues an unsigned URL", () => {
    expect(() => signedMuxCaptionsUrl(SITE, undefined, "video_live", NOW)).toThrow();
    const url = new URL(signedMuxCaptionsUrl(SITE, SECRET, "video_live", NOW));
    expect(url.pathname).toBe("/api/mux/captions");
    expect([...url.searchParams.keys()]).toEqual(["videoResourceId", "exp", "sig"]);
    expect(url.searchParams.get("exp")).toBe(String(NOW + 3600));
  });
});

describe("signed caption route", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const exp = NOW + 600;
  const signed = (id: string) => urlFor(id, exp, signMuxCaptions(SECRET, id, exp));

  it("returns only the SRT of a live video for a valid signature", async () => {
    const response = await serveMuxCaptions(signed("video_live"), SECRET, findVideoSrt, NOW);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(SRT);
  });

  it("answers 404, without a lookup, for a bad, expired or other-id signature, or no secret", async () => {
    const lookup = vi.fn(findVideoSrt);
    const good = signMuxCaptions(SECRET, "video_live", exp);
    for (const [url, secret, now] of [
      [urlFor("video_live", exp, `${good.slice(0, -1)}0`), SECRET, NOW],
      [urlFor("video_live", exp, good), SECRET, exp + 1],
      [urlFor("video_live", exp, signMuxCaptions(SECRET, "video_other", exp)), SECRET, NOW],
      [`${SITE}/api/mux/captions?videoResourceId=video_live`, SECRET, NOW],
      [signed("video_live"), undefined, NOW],
    ] as const) {
      const response = await serveMuxCaptions(url, secret, lookup, now);
      expect(response.status, url).toBe(404);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("logs a refusal as a fixed code, without the address", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const lookup = async () => "never";
    await serveMuxCaptions(signed("video_live"), SECRET, lookup, exp + 1);
    await serveMuxCaptions(`${SITE}/api/mux/captions?videoResourceId=video_live`, SECRET, lookup, NOW);
    await serveMuxCaptions(signed("video_live"), undefined, lookup, NOW);
    expect(log.mock.calls.flat()).toEqual([
      '{"event":"mux.captions.refused","reason":"bad_signature"}',
      '{"event":"mux.captions.refused","reason":"bad_signature"}',
      '{"event":"mux.captions.refused","reason":"no_secret"}',
    ]);
  });

  it("answers 404 for a draft post, a slug, a deleted video and a video with no SRT, even when signed", async () => {
    // post_draft carries an SRT and the slug "video_live"; neither may leak.
    for (const id of ["post_draft", "video_gone", "video_no_srt", "missing"]) {
      const response = await serveMuxCaptions(signed(id), SECRET, findVideoSrt, NOW);
      expect(response.status, id).toBe(404);
    }
    expect(h.whereSql.every((sql) => !sql.includes("JSON_EXTRACT"))).toBe(true);
  });

  it("is public by its exact path only; the unsigned CourseBuilder SRT path stays closed", () => {
    const anon = { signedIn: false, roles: [], hasBearer: false };
    expect(decideAccess("/api/mux/captions", anon)).toBe("allow");
    expect(decideAccess("/api/coursebuilder/srt/internal", anon)).toBe("deny");
    expect(decideAccess("/api/coursebuilder/srt", anon)).toBe("deny");
    expect(decideAccess("/api/mux/captions/extra", anon)).toBe("deny");
    expect(decideAccess("/api/mux", anon)).toBe("deny");
  });
});

describe("the package caption step is filtered out and replaced", () => {
  it("drops add-srt-mux-asset, and no remaining core function listens for SRT-ready", () => {
    const srtListeners = (fns: readonly unknown[]) =>
      fns.filter((fn) => triggerEvents(fn).includes(VIDEO_SRT_READY_EVENT)).map(configId);
    // A listener declared inside a trigger array is caught too.
    expect(
      srtListeners([
        { config: { id: "in-array" }, trigger: [{ event: "other/event" }, { event: VIDEO_SRT_READY_EVENT }] },
        { config: { id: "cron" }, trigger: { cron: "0 * * * *" } },
      ]),
    ).toEqual(["in-array"]);
    // If a package bump renames or adds a listener, this fails instead of
    // letting the old unsigned, delete-first step run alongside ours.
    expect(srtListeners(courseBuilderCoreFunctions)).toEqual([...REPLACED_CORE_FUNCTION_IDS]);
    expect(srtListeners(builderCoreFunctions)).toEqual([]);
    expect(builderCoreFunctions).toHaveLength(
      courseBuilderCoreFunctions.length - REPLACED_CORE_FUNCTION_IDS.size - LIVE_UPDATE_ONLY_FUNCTION_IDS.size,
    );
  });

  it("registers the builder's function on SRT-ready in the Inngest config", () => {
    expect(triggerEvents(captions.muxCaptions)).toEqual([VIDEO_SRT_READY_EVENT]);
    expect(configId(captions.muxCaptions)).toBe(captions.MUX_CAPTIONS_FUNCTION_ID);
    const config = readFileSync(fileURLToPath(new URL("../../src/inngest/inngest.config.ts", import.meta.url)), "utf8");
    expect(config).toContain("...builderCoreFunctions.map(");
    expect(config).not.toContain("courseBuilderCoreFunctions");
    expect(config).toMatch(/^\t\tmuxCaptions,$/m);
  });
});

/** A fake Mux Video API: one asset, and a scripted status for each new track. */
function fakeMux(options: {
  assetStatuses?: string[];
  newTrackStatuses: string[];
  tracks?: FakeTrack[];
  /** Every rename (PATCH) fails (HTTP 500). */
  renameFailures?: number;
  /** Every asset lookup fails (HTTP 500) once a track has been added. */
  lookupFailsAfterAdd?: boolean;
  /** A track that first shows up on the first asset lookup after our add. */
  lateTrack?: FakeTrack;
  /** Every track delete fails (HTTP 500). */
  deleteFails?: boolean;
}) {
  const calls: string[] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  const posted: Record<string, unknown>[] = [];
  const assetStatuses = [...(options.assetStatuses ?? ["ready"])];
  const newStatuses = [...options.newTrackStatuses];
  let tracks: FakeTrack[] = [...(options.tracks ?? [
    { id: "video_track", type: "video" },
    { id: "old_captions", type: "text", status: "ready", name: "English", text_type: "subtitles", language_code: "en-US" },
  ])];
  const renamed: string[] = [];
  let renameFailures = options.renameFailures ?? 0;
  let late = options.lateTrack;
  let created = 0;
  // Mux: a text track's name is unique on its asset, compared trimmed and
  // case-insensitively, across every status, preparing and errored included.
  const nameTaken = (name: unknown, exceptId?: string) =>
    tracks.some(
      (t) =>
        t.type === "text" &&
        t.id !== exceptId &&
        (t.name ?? "").trim().toLowerCase() === String(name ?? "").trim().toLowerCase(),
    );
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchFake = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    redirects.push(init?.redirect);
    const path = url.pathname.replace("/video/v1/assets/asset_1", "");
    if (method === "GET" && path === "" && options.lookupFailsAfterAdd && created > 0) {
      return json({ error: "unavailable" }, 500);
    }
    if (method === "DELETE" && options.deleteFails) {
      return json({ error: "unavailable" }, 500);
    }
    if (method === "GET" && path === "") {
      if (late && created > 0) {
        tracks = [...tracks, late];
        late = undefined;
      }
      const status = assetStatuses.length > 1 ? assetStatuses.shift() : assetStatuses[0];
      tracks = tracks.map((t) =>
        t.id.startsWith("new_") && t.status === "preparing" && newStatuses.length > 0
          ? { ...t, status: newStatuses.shift() ?? "preparing" }
          : t,
      );
      return json({ data: { id: "asset_1", status, tracks, playback_ids: [] } });
    }
    if (method === "POST" && path === "/tracks") {
      const body: unknown = JSON.parse(String(init?.body));
      posted.push(isRecord(body) ? body : {});
      const field = (key: string) => {
        const value = isRecord(body) ? body[key] : undefined;
        return typeof value === "string" ? value : undefined;
      };
      if (nameTaken(field("name"))) {
        return json({ error: { type: "invalid_parameters", messages: ["name must be unique"] } }, 400);
      }
      created += 1;
      const track: FakeTrack = {
        id: `new_${created}`,
        type: "text",
        status: "preparing",
        name: field("name"),
        text_type: field("text_type"),
        language_code: field("language_code"),
      };
      tracks = [...tracks, track];
      return json({ data: track }, 201);
    }
    if (method === "PATCH" && path.startsWith("/tracks/")) {
      const id = path.slice("/tracks/".length);
      if (renameFailures > 0) {
        renameFailures -= 1;
        return json({ error: "unavailable" }, 500);
      }
      const body: unknown = JSON.parse(String(init?.body));
      const name = isRecord(body) ? body.name : undefined;
      if (nameTaken(name, id)) {
        return json({ error: { type: "invalid_parameters", messages: ["name must be unique"] } }, 400);
      }
      tracks = tracks.map((t) => (t.id === id ? { ...t, name: String(name) } : t));
      renamed.push(id);
      return json({ data: tracks.find((t) => t.id === id) });
    }
    if (method === "DELETE" && path.startsWith("/tracks/")) {
      const id = path.slice("/tracks/".length);
      tracks = tracks.filter((t) => t.id !== id);
      return new Response(null, { status: 204 });
    }
    return json({ error: "unexpected" }, 500);
  });
  return { calls, redirects, posted, renamed, fetchFake, tracks: () => tracks };
}

type FakeTrack = { id: string; type: string; status?: string; name?: string; text_type?: string; language_code?: string };
const RUN_ID = "01JFAKERUN0000ABCDEF";
// The last 12 letters and digits of the run id; pinned in a test below.
const TEMP_NAME = "English (updating UN0000ABCDEF)";

const STEP_ATTEMPTS = 4;

const runCaptions = async (videoResourceId = "video_live") => {
  const handler = isRecord(captions.muxCaptions) ? captions.muxCaptions.handler : undefined;
  if (typeof handler !== "function") throw new Error("mux-captions handler not captured");
  const steps: string[] = [];
  const result: unknown = await Reflect.apply(handler, undefined, [
    {
      event: { name: VIDEO_SRT_READY_EVENT, data: { videoResourceId } },
      runId: RUN_ID,
      step: {
        // Like Inngest: a step that throws is retried, and only once its
        // attempts are spent does the error reach the handler.
        run: async <T,>(name: string, fn: () => Promise<T>) => {
          steps.push(name);
          let last: unknown;
          for (let attempt = 0; attempt < STEP_ATTEMPTS; attempt++) {
            try {
              const out = await fn();
              return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
            } catch (error) {
              last = error;
            }
          }
          throw new Error(`step ${name} failed`, { cause: last });
        },
        sleep: async (name: string) => {
          steps.push(`sleep:${name}`);
        },
      },
    },
  ]);
  return { result, steps };
};

describe("builder caption step: add the signed track, wait for ready, then delete the old", () => {
  let logs: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW * 1000);
    logs = [];
    for (const level of ["info", "error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(String(args[0]));
      });
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("adds the new track with a signed URL, and deletes the old one only once the new one is ready", async () => {
    const mux = fakeMux({ assetStatuses: ["preparing", "ready"], newTrackStatuses: ["preparing", "ready"] });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });

    const add = mux.calls.indexOf("POST /video/v1/assets/asset_1/tracks");
    const remove = mux.calls.indexOf("DELETE /video/v1/assets/asset_1/tracks/old_captions");
    const rename = mux.calls.indexOf("PATCH /video/v1/assets/asset_1/tracks/new_1");
    expect(add).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(add);
    // Renamed to English only after the old English track is gone.
    expect(rename).toBeGreaterThan(remove);
    expect(mux.posted[0]).toMatchObject({ name: TEMP_NAME });
    expect(mux.tracks().find((t) => t.id === "new_1")?.name).toBe("English");
    // Between the add and the delete: preparing, then ready, then the remove step's own re-read.
    expect(mux.calls.slice(add + 1, remove).filter((c) => c === "GET /video/v1/assets/asset_1")).toHaveLength(3);
    expect(mux.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE /video/v1/assets/asset_1/tracks/old_captions"]);
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "new_1"]);

    const [body] = mux.posted;
    const url = new URL(String(isRecord(body) ? body.url : ""));
    expect(url.origin + url.pathname).toBe(`${SITE}/api/mux/captions`);
    expect(verifyMuxCaptions(SECRET, url.searchParams.get("videoResourceId"), url.searchParams.get("sig"), url.searchParams.get("exp"), NOW)).toBe(true);
    expect(url.searchParams.get("videoResourceId")).toBe("video_live");
    expect(body).toMatchObject({ type: "text", text_type: "subtitles", closed_captions: true, language_code: "en-US" });
  });

  it("serves Mux the video's SRT from the URL it was given", async () => {
    const mux = fakeMux({ newTrackStatuses: ["ready"] });
    vi.stubGlobal("fetch", mux.fetchFake);
    await runCaptions();
    const [body] = mux.posted;
    const response = await serveMuxCaptions(String(isRecord(body) ? body.url : ""), SECRET, findVideoSrt, NOW + 3000);
    expect(await response.text()).toBe(SRT);
  });

  it("keeps the old captions when the new track errors, removes the failed one, and logs add-failed", async () => {
    const mux = fakeMux({ newTrackStatuses: ["errored"] });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "add-failed", reason: "errored" });
    expect(mux.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE /video/v1/assets/asset_1/tracks/new_1"]);
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "old_captions"]);
    const failed = logs.map((l) => JSON.parse(l)).find((l) => isRecord(l) && l.event === "mux.captions.add-failed");
    expect(failed).toMatchObject({ assetId: "asset_1", videoResourceId: "video_live", trackId: "new_1", reason: "errored" });
  });

  it("keeps the old captions when the new track never gets ready, after a bounded wait", async () => {
    const mux = fakeMux({ newTrackStatuses: [] });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result, steps } = await runCaptions();
    expect(result).toEqual({ status: "add-failed", reason: "timeout" });
    expect(steps.filter((s) => s.startsWith("sleep:wait for the captions track"))).toHaveLength(captions.TRACK_WAIT_ATTEMPTS);
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "old_captions"]);
  });

  it("when every lookup fails after the add: bounded, the new track removed, the old kept, add-failed logged", async () => {
    const mux = fakeMux({ newTrackStatuses: [], lookupFailsAfterAdd: true });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result, steps } = await runCaptions();
    expect(result).toEqual({ status: "add-failed", reason: "lookup-failed" });
    expect(steps.filter((s) => s.startsWith("check the captions track"))).toHaveLength(captions.TRACK_WAIT_ATTEMPTS);
    expect(mux.calls.filter((c) => c.startsWith("DELETE"))).toEqual(["DELETE /video/v1/assets/asset_1/tracks/new_1"]);
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "old_captions"]);
    const failed = logs.map((l) => JSON.parse(l)).filter((l) => isRecord(l) && l.event === "mux.captions.add-failed");
    expect(failed).toEqual([
      expect.objectContaining({ assetId: "asset_1", trackId: "new_1", reason: "lookup-failed" }),
    ]);
  });

  it("a lookup that fails and then recovers still finishes the replacement", async () => {
    const mux = fakeMux({ newTrackStatuses: ["ready"] });
    let failures = 2;
    const flaky = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && mux.posted.length > 0 && failures > 0) {
        failures -= 1;
        throw new TypeError("fetch failed");
      }
      return mux.fetchFake(input, init);
    });
    vi.stubGlobal("fetch", flaky);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "new_1"]);
  });

  it("if removing the failed track also fails, the run still ends add-failed and logs it", async () => {
    const mux = fakeMux({ newTrackStatuses: ["errored"], deleteFails: true });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "add-failed", reason: "errored" });
    expect(mux.tracks().map((t) => t.id)).toContain("old_captions");
    const events = logs.map((l) => JSON.parse(l)).map((l) => (isRecord(l) ? l.event : undefined));
    expect(events).toContain("mux.captions.add-failed");
    expect(events).toContain("mux.captions.remove-failed");
  });

  it("never follows a redirect off the Mux host: every request says redirect: 'error'", async () => {
    for (const scenario of [
      fakeMux({ newTrackStatuses: ["preparing", "ready"] }),
      fakeMux({ newTrackStatuses: ["errored"] }),
    ]) {
      vi.stubGlobal("fetch", scenario.fetchFake);
      await runCaptions();
      expect(scenario.redirects.length).toBeGreaterThanOrEqual(4);
      expect(new Set(scenario.redirects)).toEqual(new Set(["error"]));
    }
  });

  it("the fake Mux rejects a duplicate track name, trimmed and case-insensitively, across statuses", async () => {
    const mux = fakeMux({
      newTrackStatuses: [],
      tracks: [{ id: "broken", type: "text", status: "errored", name: "ENGLISH ", text_type: "subtitles", language_code: "en" }],
    });
    const post = (name: string) =>
      mux.fetchFake("https://api.mux.com/video/v1/assets/asset_1/tracks", { method: "POST", body: JSON.stringify({ name, type: "text" }) });
    expect((await post(" english")).status).toBe(400);
    expect((await post("English (updating x)")).status).toBe(201);
    expect((await post("english (UPDATING x) ")).status).toBe(400);
  });

  it("deletes only its own English subtitle tracks: other languages and chapters stay", async () => {
    const sub = (id: string, name: string, language_code: string, text_type = "subtitles"): FakeTrack => ({
      id,
      type: "text",
      status: "ready",
      name,
      text_type,
      language_code,
    });
    const mux = fakeMux({
      newTrackStatuses: ["ready"],
      tracks: [
        { id: "video_track", type: "video" },
        { id: "audio_track", type: "audio", name: "English" },
        sub("old_captions", "English", "en-US"),
        sub("stale_update", "English (updating OLDRUN)", "en"),
        sub("spanish", "Español", "es"),
        sub("sdh", "English (SDH)", "en"),
        sub("chapter_track", "Chapters", "en", "chapters"),
      ],
    });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });
    expect(mux.calls.filter((c) => c.startsWith("DELETE")).sort()).toEqual([
      "DELETE /video/v1/assets/asset_1/tracks/old_captions",
      "DELETE /video/v1/assets/asset_1/tracks/stale_update",
    ]);
    expect(mux.tracks().map((t) => t.id)).toEqual(["video_track", "audio_track", "spanish", "sdh", "chapter_track", "new_1"]);
    expect(mux.tracks().find((t) => t.id === "new_1")?.name).toBe("English");
  });

  it("a rename that fails once is retried, and the run ends replaced", async () => {
    const mux = fakeMux({ newTrackStatuses: ["ready"], renameFailures: 1 });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });
    expect(mux.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(2);
    expect(mux.tracks().find((t) => t.id === "new_1")?.name).toBe("English");
    expect(logs.some((l) => l.includes("mux.captions.rename-failed"))).toBe(false);
    expect(logs.filter((l) => l.includes("mux.captions.replaced"))).toHaveLength(1);
  });

  it("only once the rename's retries are spent: logged, replaced-unrenamed, the track kept under its temporary name", async () => {
    const mux = fakeMux({ newTrackStatuses: ["ready"], renameFailures: Number.POSITIVE_INFINITY });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced-unrenamed", trackId: "new_1" });
    expect(mux.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(STEP_ATTEMPTS);
    expect(logs.filter((l) => l.includes("mux.captions.rename-failed"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("mux.captions.replaced"))).toBe(false);
    expect(mux.tracks().map((t) => [t.id, t.name])).toEqual([
      ["video_track", undefined],
      ["new_1", TEMP_NAME],
    ]);
    const failed = logs.map((l) => JSON.parse(l)).find((l) => isRecord(l) && l.event === "mux.captions.rename-failed");
    expect(failed).toMatchObject({ assetId: "asset_1", trackId: "new_1" });
    // The next run treats the leftover as its own and replaces it.
    expect(muxTracks.isOwnCaptionsTrack({ id: "new_1", type: "text", name: TEMP_NAME, text_type: "subtitles", language_code: "en-US" })).toBe(true);
  });

  it("the temporary name is stable for a run and differs between runs", () => {
    expect(muxTracks.temporaryCaptionsName(RUN_ID)).toBe(TEMP_NAME);
    expect(muxTracks.temporaryCaptionsName(RUN_ID)).toBe(muxTracks.temporaryCaptionsName(RUN_ID));
    expect(muxTracks.temporaryCaptionsName("01JFAKERUN0000ABCDEG")).not.toBe(TEMP_NAME);
  });

  it("a retry of the same run reuses its temporary track instead of adding another", async () => {
    const mux = fakeMux({
      newTrackStatuses: [],
      tracks: [
        { id: "video_track", type: "video" },
        { id: "old_captions", type: "text", status: "ready", name: "English", text_type: "subtitles", language_code: "en-US" },
        { id: "from_first_try", type: "text", status: "ready", name: TEMP_NAME, text_type: "subtitles", language_code: "en-US" },
      ],
    });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "from_first_try" });
    expect(mux.posted).toEqual([]);
    expect(mux.tracks().map((t) => [t.id, t.name])).toEqual([
      ["video_track", undefined],
      ["from_first_try", "English"],
    ]);
  });

  it("a retry clears its own errored temporary track, then adds a fresh one", async () => {
    const mux = fakeMux({
      newTrackStatuses: ["ready"],
      tracks: [
        { id: "video_track", type: "video" },
        { id: "old_captions", type: "text", status: "ready", name: "English", text_type: "subtitles", language_code: "en-US" },
        { id: "errored_try", type: "text", status: "errored", name: TEMP_NAME, text_type: "subtitles", language_code: "en-US" },
      ],
    });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });
    const clear = mux.calls.indexOf("DELETE /video/v1/assets/asset_1/tracks/errored_try");
    expect(clear).toBeGreaterThan(-1);
    expect(clear).toBeLessThan(mux.calls.indexOf("POST /video/v1/assets/asset_1/tracks"));
    expect(mux.tracks().map((t) => [t.id, t.name])).toEqual([
      ["video_track", undefined],
      ["new_1", "English"],
    ]);
  });

  it("does nothing to Mux for a video with no asset, and stops on an errored asset", async () => {
    const mux = fakeMux({ assetStatuses: ["errored"], newTrackStatuses: [] });
    vi.stubGlobal("fetch", mux.fetchFake);
    expect((await runCaptions("video_no_srt")).result).toEqual({ status: "no-mux-asset" });
    expect(mux.calls).toEqual([]);
    expect((await runCaptions()).result).toEqual({ status: "asset-errored" });
    expect(mux.calls.some((c) => c.startsWith("POST") || c.startsWith("DELETE"))).toBe(false);
  });

  it("one run per video: a newer srt-ready cancels the run in progress", () => {
    const config = isRecord(captions.muxCaptions) ? captions.muxCaptions.config : undefined;
    expect(config).toMatchObject({ singleton: { key: "event.data.videoResourceId", mode: "cancel" } });
    // A concurrency limit doesn't count sleeping runs, so it can't stand in.
    expect(isRecord(config) && "concurrency" in config).toBe(false);
  });

  it("a cancelled run's temporary track that lands during the wait is deleted too, once this run's track is ready", async () => {
    const mux = fakeMux({
      newTrackStatuses: ["preparing", "ready"],
      lateTrack: { id: "late_cancelled", type: "text", status: "preparing", name: "English (updating LATERUN)", text_type: "subtitles", language_code: "en-US" },
    });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { result } = await runCaptions();
    expect(result).toEqual({ status: "replaced", trackId: "new_1" });
    const deleted = mux.calls.indexOf("DELETE /video/v1/assets/asset_1/tracks/late_cancelled");
    const add = mux.calls.indexOf("POST /video/v1/assets/asset_1/tracks");
    const ready = mux.calls.indexOf("GET /video/v1/assets/asset_1", add + 1);
    expect(deleted).toBeGreaterThan(mux.calls.indexOf("GET /video/v1/assets/asset_1", ready + 1));
    expect(mux.tracks().map((t) => [t.id, t.name])).toEqual([
      ["video_track", undefined],
      ["new_1", "English"],
    ]);
    expect(logs.map((l) => JSON.parse(l)).find((l) => isRecord(l) && l.event === "mux.captions.replaced")).toMatchObject({ removed: 2 });
  });

  for (const status of ["preparing", "ready", "errored"]) {
    it(`a cancelled run's ${status} temporary track is deleted, only after this run's own track is ready`, async () => {
      const mux = fakeMux({
        newTrackStatuses: ["preparing", "ready"],
        tracks: [
          { id: "video_track", type: "video" },
          { id: "old_captions", type: "text", status: "ready", name: "English", text_type: "subtitles", language_code: "en-US" },
          { id: "cancelled_run", type: "text", status, name: "English (updating CANCELLEDRUN)", text_type: "subtitles", language_code: "en-US" },
        ],
      });
      vi.stubGlobal("fetch", mux.fetchFake);
      const { result } = await runCaptions();
      expect(result).toEqual({ status: "replaced", trackId: "new_1" });
      const deleted = mux.calls.indexOf("DELETE /video/v1/assets/asset_1/tracks/cancelled_run");
      const lookups = mux.calls
        .map((c, i) => [c, i] as const)
        .filter(([c]) => c === "GET /video/v1/assets/asset_1")
        .map(([, i]) => i);
      // Deleted after the lookup that saw the new track ready (the last one), never before.
      expect(deleted).toBeGreaterThan(lookups.at(-1) ?? Number.POSITIVE_INFINITY);
      expect(mux.tracks().map((t) => [t.id, t.name])).toEqual([
        ["video_track", undefined],
        ["new_1", "English"],
      ]);
    });
  }

  it("step ids stay unique, as Inngest requires", async () => {
    const mux = fakeMux({ assetStatuses: ["preparing", "preparing", "ready"], newTrackStatuses: ["preparing", "ready"] });
    vi.stubGlobal("fetch", mux.fetchFake);
    const { steps } = await runCaptions();
    expect(new Set(steps).size).toBe(steps.length);
  });

  it("why it is replaced: the package step deletes the old captions first, then sends Mux the unsigned, closed path", async () => {
    const mux = fakeMux({ newTrackStatuses: [] });
    vi.stubGlobal("fetch", mux.fetchFake);
    await addSrtToMuxAssetHandler({
      event: { name: VIDEO_SRT_READY_EVENT, data: { videoResourceId: "video_live" } },
      step: {
        run: async (_name: string, fn: () => unknown) => fn(),
        sleep: async () => undefined,
        sendEvent: async () => undefined,
      },
      db: { getVideoResource: async () => ({ muxAssetId: "asset_1" }) },
      siteRootUrl: SITE,
    } as unknown as Parameters<typeof addSrtToMuxAssetHandler>[0]);
    const remove = mux.calls.indexOf("DELETE /video/v1/assets/asset_1/tracks/old_captions");
    const add = mux.calls.indexOf("POST /video/v1/assets/asset_1/tracks");
    expect(remove).toBeGreaterThan(-1);
    expect(remove).toBeLessThan(add);
    const [body] = mux.posted;
    const url = new URL(String(isRecord(body) ? body.url : ""));
    expect(url.pathname).toBe("/api/coursebuilder/srt/internal");
    expect(url.searchParams.has("sig")).toBe(false);
    expect(decideAccess(url.pathname, { signedIn: false, roles: [], hasBearer: false })).toBe("deny");
  });
});
