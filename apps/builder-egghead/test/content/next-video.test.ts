import { describe, expect, it } from "vitest";
import { nextVideo } from "@/utils/next-video";

describe("the video an editor shows when its page's data arrives", () => {
  it.each([
    ["nothing uploaded here", null, "video_a", { id: "video_a", uploaded: null }],
    ["nothing at all", null, undefined, { id: undefined, uploaded: null }],
    ["an older video", "video_c", "video_b", { id: "video_c", uploaded: "video_c" }],
    ["no video yet", "video_c", undefined, { id: "video_c", uploaded: "video_c" }],
    ["the upload itself", "video_c", "video_c", { id: "video_c", uploaded: null }],
  ])("%s", (_, uploaded, incoming, expected) => {
    expect(nextVideo(uploaded, incoming)).toEqual(expected);
  });

  it("follows the page again once the upload has arrived", () => {
    const { uploaded } = nextVideo("video_c", "video_c");
    expect(nextVideo(uploaded, "video_d").id).toBe("video_d");
  });
});
