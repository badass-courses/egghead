import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import {
  signTranscriptionCallback,
  signedTranscriptionCallbackUrl,
  TRANSCRIPTION_CALLBACK_SKEW_SECONDS,
  TRANSCRIPTION_CALLBACK_TTL_SECONDS,
  verifyTranscriptionCallback,
} from "../../src/coursebuilder/transcription-callback-signature";

/**
 * Produced by @coursebuilder/core 3.3.1's own `signTranscriptionCallback`
 * (dist/providers/deepgram.js), so this module stays byte-identical and the
 * later move to core's `callbackSecret` keeps every issued URL valid.
 */
const FIRST_VECTOR = {
  secret: "synthetic-secret-a",
  videoResourceId: "video_1",
  expiresAt: 1797345600,
  sig: "a242176d8a47743bdb9dffd55b4818f60094c712b571326a228b37e3721e1037",
};
const CORE_3_3_1_VECTORS = [
  FIRST_VECTOR,
  {
    secret: "synthetic-secret-a",
    videoResourceId: "video_2",
    expiresAt: 1797345600,
    sig: "523572d4f34540e867c55cf1a362e2a11828a89d622b3615c5368f00d1e2d7b9",
  },
  {
    secret: "synthetic-secret-b",
    videoResourceId: "video_1",
    expiresAt: 1797345600,
    sig: "7c5682cf30e9005ffd4ed78da7823caa226d54aa5d6b29adb431ac59b0272232",
  },
  {
    secret: "synthetic-secret-a",
    videoResourceId: "legacy-video_9f2c",
    expiresAt: 1797432000,
    sig: "c157f92712008db5d54b7b6c691e129d0f68bccec6fb343cecf66e850797730b",
  },
  {
    secret: "ünïcødé secret ✓",
    videoResourceId: "intro-x9y8z7.mp4",
    expiresAt: 1800000000,
    sig: "7a3480b9d57375f435eeb5a333ccac61561a63f0d4f265eebe55adea055899e0",
  },
];

describe("transcription callback signatures match core 3.3.1 byte for byte (sec-20261214-049)", () => {
  it.each(CORE_3_3_1_VECTORS)("signs $videoResourceId at $expiresAt like core", (vector) => {
    expect(signTranscriptionCallback(vector.secret, vector.videoResourceId, vector.expiresAt)).toBe(vector.sig);
    const justIssued = vector.expiresAt - TRANSCRIPTION_CALLBACK_TTL_SECONDS;
    expect(
      verifyTranscriptionCallback(vector.secret, vector.videoResourceId, vector.sig, String(vector.expiresAt), justIssued),
    ).toBe(true);
  });

  it("uses core's TTL and skew", () => {
    expect(TRANSCRIPTION_CALLBACK_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(TRANSCRIPTION_CALLBACK_SKEW_SECONDS).toBe(5 * 60);
  });
});

describe("verifyTranscriptionCallback refuses everything but an exact, live signature", () => {
  const v = FIRST_VECTOR;
  const exp = String(v.expiresAt);
  const now = v.expiresAt - 3600;

  it("refuses a missing secret, signature or expiry", () => {
    expect(verifyTranscriptionCallback(undefined, v.videoResourceId, v.sig, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback("", v.videoResourceId, v.sig, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, null, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, null, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, "", v.sig, exp, now)).toBe(false);
  });

  it("refuses another secret, another video, a changed expiry and a truncated or padded signature", () => {
    expect(verifyTranscriptionCallback("synthetic-secret-b", v.videoResourceId, v.sig, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, "video_2", v.sig, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, String(v.expiresAt + 1), now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig.slice(0, -1), exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, `${v.sig}0`, exp, now)).toBe(false);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig.toUpperCase(), exp, now)).toBe(false);
  });

  it("refuses a malformed expiry", () => {
    for (const bad of ["", "-1", "1.5", "1e9", " 1797345600", "1797345600 ", "1234567890123"]) {
      expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, bad, now)).toBe(false);
    }
  });

  it("accepts up to the expiry itself, and refuses one second after", () => {
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, exp, v.expiresAt)).toBe(true);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, exp, v.expiresAt + 1)).toBe(false);
  });

  it("accepts an expiry within TTL plus skew, and refuses one further out", () => {
    const edge = v.expiresAt - TRANSCRIPTION_CALLBACK_TTL_SECONDS - TRANSCRIPTION_CALLBACK_SKEW_SECONDS;
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, exp, edge)).toBe(true);
    expect(verifyTranscriptionCallback(v.secret, v.videoResourceId, v.sig, exp, edge - 1)).toBe(false);
  });
});

describe("signedTranscriptionCallbackUrl", () => {
  it("builds core 3.3's URL: videoResourceId, exp, sig, in that order", () => {
    const v = FIRST_VECTOR;
    const build = signedTranscriptionCallbackUrl(
      () => v.secret,
      () => v.expiresAt - TRANSCRIPTION_CALLBACK_TTL_SECONDS,
    );
    expect(build({ baseUrl: "https://builder.test/api/coursebuilder/webhook/deepgram", params: { videoResourceId: v.videoResourceId } })).toBe(
      `https://builder.test/api/coursebuilder/webhook/deepgram?videoResourceId=${v.videoResourceId}&exp=${v.expiresAt}&sig=${v.sig}`,
    );
  });

  it("throws rather than issuing an unsigned URL when the secret is missing or empty", () => {
    const input = { baseUrl: "https://builder.test/cb", params: { videoResourceId: "video_1" } };
    expect(() => signedTranscriptionCallbackUrl(() => undefined)(input)).toThrow("not configured");
    expect(() => signedTranscriptionCallbackUrl(() => "")(input)).toThrow("not configured");
    expect(() => signTranscriptionCallback(undefined, "video_1", 1)).toThrow("not configured");
  });

  it("throws without a videoResourceId", () => {
    expect(() => signedTranscriptionCallbackUrl(() => "s")({ baseUrl: "https://b.test/cb", params: {} })).toThrow(
      "videoResourceId",
    );
  });
});
