import assert from "node:assert/strict";
import { test } from "node:test";
import { readVideos, VideoImportError, videoRows } from "./rails-lesson-videos-input";

const playback = "synthetic".repeat(5);
const mux = {
  railsId: 900000001,
  slug: "synthetic-one",
  pro: true,
  duration: 42,
  host: "mux",
  hls: `https://stream.mux.com/${playback}.m3u8`,
};
const old = {
  ...mux,
  railsId: 900000002,
  slug: "synthetic-two",
  host: "old",
  hls: "https://d2c5owlt6rorc3.cloudfront.net/synthetic/playlist.m3u8",
};

void test("strict flat records reject malformed, missing, extra and escaped duplicate keys", () => {
  for (const data of [
    null,
    [],
    mux,
    [{ ...mux, pro: undefined }],
    [{ ...mux, extra: true }],
    [{ ...mux, duration: -1 }],
    [{ ...mux, railsId: 1.5 }],
    [{ ...mux, pro: 1 }],
    [{ ...mux, slug: "../bad" }],
    [{ ...old, host: "other" }],
  ])
    assert.throws(() => readVideos(JSON.stringify(data)), VideoImportError);
  assert.throws(
    () => readVideos(JSON.stringify([mux]).replace('"pro"', '"p\\u0072o":false,"pro"')),
    /Duplicate/,
  );
  assert.throws(() => readVideos(`[{"${playback}"`), /^Error: Invalid JSON$/);
});

void test("reject repeated identities, repeated sources and private text in another record", () => {
  for (const row of [
    { ...old, railsId: mux.railsId },
    { ...old, slug: mux.slug },
    { ...old, host: "mux", hls: mux.hls },
    { ...old, slug: "prefix-" + playback },
    { ...old, hls: old.hls.replace("playlist", playback) },
  ])
    assert.throws(() => readVideos(JSON.stringify([mux, row])), VideoImportError);
  assert.throws(
    () => readVideos(JSON.stringify([old, { ...mux, hls: old.hls, host: "old" }])),
    /Duplicate/,
  );
});

void test("only canonical HTTPS playlist paths with the declared host are accepted", () => {
  for (const row of [mux, old]) {
    for (const hls of [
      row.hls.replace("https:", "http:"),
      row.hls.replace("//", "//user@"),
      row.hls.replace(".net/", ".net:443/").replace(".com/", ".com:443/"),
      row.hls.replace("https://", "https://wrong.invalid/"),
      row.hls + "?key=x",
      row.hls + "#",
      row.hls.replace(".m3u8", ".mp4"),
      row.hls.replace(".m3u8", "/../a.m3u8"),
      row.hls.replace(".m3u8", "%2f.m3u8"),
      row.host === "mux" ? old.hls : mux.hls,
    ])
      assert.throws(() => readVideos(JSON.stringify([{ ...row, hls }])), /Invalid video source/);
  }
  for (const id of ["short", playback + "-", "x".repeat(129)])
    assert.throws(
      () => readVideos(JSON.stringify([{ ...mux, hls: mux.hls.replace(playback, id) }])),
      /Invalid video source/,
    );
});

void test("only the video carries its source and each kind has exactly one playback field", () => {
  for (const row of readVideos(JSON.stringify([mux, old]))) {
    const { video, links } = videoRows(row, ["a", "b"], "owner", "plan", new Date(0));
    assert.equal("muxPlaybackId" in video.fields, row.host === "mux");
    assert.equal("currentVideoHlsUrl" in video.fields, row.host === "old");
    assert.equal(JSON.stringify(links).includes(row.playback ?? row.hls), false);
  }
});
