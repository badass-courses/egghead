// sec-20261121-009 review (Sol r1): the public-poster filter must recognise every
// spelling of a Mux URL a stored field could hold, and fail closed on values it
// cannot parse. A miss puts an unsigned playback id in the shared static shell.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({ createLocalMysqlConnection: vi.fn() }));

import { isMuxUrl } from "../../src/content/lesson";

describe("isMuxUrl catches every Mux spelling", () => {
  for (const value of [
    "https://image.mux.com/x",
    "//image.mux.com/x",
    "//image.mux.com:443/x",
    "https://image.mux.com:443/x",
    "https://IMAGE.MUX.COM/x",
    "https://image.mux.com?x",
    "https://image.mux.com#x",
    "https://user@image.mux.com/x",
    "https://user:pass@image.mux.com/x",
    "https://image.mux.com./x",
    "https://image.mux.com../x",
    "https://stream.mux.com/x.m3u8",
    "https://mux.com/x",
    "image.mux.com/x/thumbnail.webp",
    "image.mux.com:443/x",
    "https://res.cloudinary.com/demo/image/fetch/https://image.mux.com/x/thumbnail.webp",
    "https://res.cloudinary.com/demo/image/fetch/https%3A%2F%2Fimage.mux.com%2Fx",
  ]) {
    it(value, () => expect(isMuxUrl(value)).toBe(true));
  }

  for (const value of ["http://[", "https://image.mux.com:bad/x", "https://exa mple.com:99999/x"]) {
    it(`fails closed on unparseable ${JSON.stringify(value)}`, () =>
      expect(isMuxUrl(value)).toBe(true));
  }
});

describe("isMuxUrl lets ordinary posters through", () => {
  for (const value of [
    "https://res.cloudinary.com/dg3gyk0gu/image/upload/v1/thumb.png",
    "https://d2eip9sf3oo6c2.cloudfront.net/lessons/thumb.png",
    "https://notmux.com/x",
    "https://example.com/notes-on-mux.company/x",
    "/images/lesson-poster.png",
  ]) {
    it(value, () => expect(isMuxUrl(value)).toBe(false));
  }
});
