import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findRow: vi.fn(),
  findRows: vi.fn(),
  findEdges: vi.fn(),
  updateFields: vi.fn(),
  send: vi.fn(),
  captions: vi.fn(() => "srt"),
  wordCaptions: vi.fn(() => "word-srt"),
  text: vi.fn(() => "transcript"),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/db", () => ({
  db: {
    query: {
      contentResource: { findFirst: mocks.findRow, findMany: mocks.findRows },
      contentResourceResource: { findMany: mocks.findEdges },
    },
  },
  courseBuilderAdapter: { updateContentResourceFields: mocks.updateFields },
}));
vi.mock("@coursebuilder/core/providers/deepgram", () => ({
  srtFromTranscriptResult: mocks.captions,
  wordLevelSrtFromTranscriptResult: mocks.wordCaptions,
  transcriptAsParagraphsWithTimestamps: mocks.text,
}));
import { saveTranscript } from "../../src/lib/transcript-query";
import { updateTranscript } from "../../src/lib/transcript-actions";
import type { DeepgramResponse } from "../../src/lib/transcript-deepgram-response";

const role = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const signIn = (id: string, roleName: string) => {
  const user = { id, roles: [role(roleName)] };
  mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
};

const row = (id: string, type: string, createdById: string) => ({
  id,
  type,
  createdById,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: {},
});
const word = { word: "hi", start: 0, end: 1, confidence: 1, punctuated_word: "Hi" };
const transcript: DeepgramResponse = {
  deepgramResults: {
    channels: [{ alternatives: [{ transcript: "Hi", words: [word] }] }],
    utterances: [
      { id: "u1", start: 0, end: 1, confidence: 1, channel: 0, transcript: "Hi", words: [word] },
    ],
  },
};

// Stored rows: alice's post holds video_a; bob's post holds video_b.
const rows = new Map([
  ["video_a", row("video_a", "videoResource", "uploader")],
  ["video_b", row("video_b", "videoResource", "uploader")],
  ["post_a", row("post_a", "post", "alice")],
  ["post_b", row("post_b", "post", "bob")],
]);
const parentOf: Record<string, string> = { video_a: "post_a", video_b: "post_b" };

const expectNoWrites = () => {
  expect(mocks.captions).not.toHaveBeenCalled();
  expect(mocks.wordCaptions).not.toHaveBeenCalled();
  expect(mocks.text).not.toHaveBeenCalled();
  expect(mocks.updateFields).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findRow.mockImplementation(async () => undefined);
  mocks.findEdges.mockImplementation(async () => []);
  mocks.findRows.mockImplementation(async () => []);
  mocks.send.mockResolvedValue({ ids: [] });
});

// The real drizzle where-clauses are opaque to the mocks, so each test wires
// the stored rows the action will see for its video id.
const storedVideo = (videoId: string, type = "videoResource") => {
  const video = rows.get(videoId);
  mocks.findRow.mockResolvedValue(video ? { ...video, type } : undefined);
  const parent = parentOf[videoId];
  mocks.findEdges.mockResolvedValue(parent ? [{ resourceId: videoId, resourceOfId: parent }] : []);
  mocks.findRows.mockResolvedValue(parent ? [rows.get(parent)] : []);
};

describe("updateTranscript checks the video and its parent post first (sec-20261214-041)", () => {
  it("refuses a contributor editing the transcript of someone else's post's video", async () => {
    signIn("alice", "contributor");
    storedVideo("video_b");
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("finds the parent post from storage: naming a post you own doesn't unlock someone else's video", async () => {
    signIn("alice", "contributor");
    storedVideo("video_b");
    const hostile = { ...transcript, postId: "post_a", parentResourceId: "post_a" };
    await expect(
      Promise.resolve(Reflect.apply(updateTranscript, undefined, ["video_b", hostile, "post_a"])),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.findEdges).toHaveBeenCalledTimes(1);
    expect(mocks.findRows).toHaveBeenCalledTimes(1);
    expectNoWrites();
  });

  it("refuses an id that is not a stored videoResource (any resource id used to work)", async () => {
    signIn("alice", "contributor");
    mocks.findRow.mockResolvedValue(undefined);
    await expect(updateTranscript("post_a", transcript)).rejects.toThrow("not found");
    expectNoWrites();
  });

  it("refuses a malformed transcript before any read or write", async () => {
    signIn("alice", "contributor");
    storedVideo("video_a");
    await expect(
      Promise.resolve(Reflect.apply(updateTranscript, undefined, ["video_a", { deepgramResults: {} }])),
    ).rejects.toThrow("Invalid transcript update");
    expectNoWrites();
  });

  it("refuses a learner and a signed-out caller", async () => {
    storedVideo("video_a");
    signIn("learner", "user");
    await expect(updateTranscript("video_a", transcript)).rejects.toThrow("Unauthorized");
    mocks.session.mockResolvedValue({ session: null, ability: getAbility() });
    await expect(updateTranscript("video_a", transcript)).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("lets the post owner save their video's transcript and fires the ready events", async () => {
    signIn("alice", "contributor");
    storedVideo("video_a");
    await updateTranscript("video_a", transcript);
    expect(mocks.updateFields).toHaveBeenCalledWith(expect.objectContaining({ id: "raw-transcript-video_a" }));
    expect(mocks.updateFields).toHaveBeenCalledWith(
      expect.objectContaining({ id: "video_a", fields: expect.objectContaining({ srt: "srt" }) }),
    );
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("uses the stored video ID for both saves, both events and the result", async () => {
    storedVideo("video_a");
    const ability = getAbility({ user: { id: "alice", roles: [role("contributor")] } });
    const saved = await saveTranscript(ability, "VIDEO_A", transcript);
    expect(mocks.updateFields.mock.calls.map(([entry]) => entry.id)).toEqual([
      "raw-transcript-video_a",
      "video_a",
    ]);
    expect(mocks.send.mock.calls.map(([event]) => event.data.videoResourceId)).toEqual([
      "video_a",
      "video_a",
    ]);
    expect(saved.videoResourceId).toBe("video_a");
  });

  it("lets an admin save any video's transcript", async () => {
    signIn("admin-user", "admin");
    storedVideo("video_b");
    await updateTranscript("video_b", transcript);
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);
  });
});
