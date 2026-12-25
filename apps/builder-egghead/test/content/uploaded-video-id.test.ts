import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({ db: {}, courseBuilderAdapter: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));

import { ourFileRouter } from "../../src/uploadthing/core";

/** What the browser is told once the file has arrived. */
const answerFor = (name: string): unknown =>
  Reflect.apply(ourFileRouter.videoUploader.onUploadComplete, undefined, [
    {
      metadata: { userId: "alice", parentResourceId: "post_a", videoResourceId: "video_b" },
      file: { url: "https://files.test/a.mp4", name, key: "key", size: 1 },
    },
  ]);

describe("the id the browser waits for after an upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("is the id the upload job will give the new video", async () => {
    const answer = await answerFor("intro.mp4");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(answer).toEqual({ videoResourceId: mocks.send.mock.calls[0]?.[0].data.fileName });
  });

  it("is new each time, whatever name or id the browser sent", async () => {
    const [first, second] = [await answerFor("video_b"), await answerFor("video_b")];
    expect(first).not.toEqual(second);
    for (const answer of [first, second]) expect(answer).not.toEqual({ videoResourceId: "video_b" });
  });

  it("is null when the upload job could not be started", async () => {
    mocks.send.mockRejectedValueOnce(new Error("queue is down"));
    expect(await answerFor("intro.mp4")).toEqual({ videoResourceId: null });
  });
});
