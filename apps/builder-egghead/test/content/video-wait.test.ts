import { describe, expect, it } from "vitest";
import { SLOW_AFTER_MS, videoFailed, videoWait } from "@/utils/video-wait";

const openedAt = Date.UTC(2026, 0, 2);
const soon = openedAt + 60_000;
const late = openedAt + SLOW_AFTER_MS;
const createdAt = new Date(openedAt);
const ready = { state: "ready", transcript: "old words", createdAt };
const wait = (options: Partial<Parameters<typeof videoWait>[0]>) =>
  videoWait({
    videoResourceId: "video_1",
    video: null,
    reprocess: null,
    openedAt,
    now: soon,
    ...options,
  });
const done = { waitingFor: null, slow: false, checkEvery: false };

describe("what an editor is waiting for", () => {
  it.each([
    ["no video", { videoResourceId: null }],
    ["ready with a transcript", { video: ready }],
    ["failed", { video: { ...ready, state: "errored", transcript: null } }],
    ["deleted", { video: { ...ready, state: "deleted", transcript: null } }],
  ])("stops asking: %s", (_, options) => {
    expect(wait(options)).toEqual(done);
    expect(wait({ ...options, now: late })).toEqual(done);
  });

  it.each([
    ["no row yet", "video", null],
    ["processing", "video", { ...ready, state: "processing" }],
    ["ready, no transcript yet", "transcript", { ...ready, transcript: null }],
    ["ready, an empty transcript", "transcript", { ...ready, transcript: "" }],
  ])("asks quickly, then slowly, and never gives up: %s", (_, waitingFor, video) => {
    expect(wait({ video })).toEqual({ waitingFor, slow: false, checkEvery: 5_000 });
    expect(wait({ video, now: late - 1 }).slow).toBe(false);
    for (const now of [late, late * 2]) {
      expect(wait({ video, now })).toEqual({ waitingFor, slow: true, checkEvery: 30_000 });
    }
  });

  it("only a failed or deleted video needs replacing at once", () => {
    const states = ["new", "processing", "preparing", "ready", "errored", "deleted"];
    expect(states.filter((state) => videoFailed({ state }))).toEqual(["errored", "deleted"]);
    expect(videoFailed(null)).toBe(false);
  });

  it("counts from the upload, so a reload doesn't start the wait again", () => {
    const stuck = { state: "processing", createdAt };
    expect(wait({ video: stuck, openedAt: late, now: late }).slow).toBe(true);
  });
});

describe("a transcript that was ordered again", () => {
  const reprocess = { videoResourceId: "video_1", since: late, transcript: "old words" };

  it("waits until the words change, with its own clock", () => {
    const again = { video: ready, reprocess };
    expect(wait({ ...again, now: late })).toEqual({
      waitingFor: "transcript",
      slow: false,
      checkEvery: 5_000,
    });
    // The same words may come back, so the wait has to end in a message.
    expect(wait({ ...again, now: late + SLOW_AFTER_MS }).slow).toBe(true);
    expect(wait({ ...again, video: { ...ready, transcript: "new words" }, now: late })).toEqual(
      done,
    );
  });

  it("is forgotten when the video is replaced", () => {
    expect(wait({ videoResourceId: "video_2", video: ready, reprocess, now: late })).toEqual(done);
  });

  it("covers a first transcript that never came", () => {
    const missing = { ...ready, transcript: null };
    const first = { ...reprocess, transcript: null };
    expect(wait({ video: missing, reprocess: first, now: late }).slow).toBe(false);
    expect(wait({ video: ready, reprocess: first, now: late })).toEqual(done);
  });
});
