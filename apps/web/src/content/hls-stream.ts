/** Firefox can't play an HLS stream in a plain `<video>`. The Mux player can, from any host. */
export function isHlsStream(url: string) {
  return /\.m3u8(?:[?#]|$)/i.test(url);
}
