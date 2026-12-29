/** Use the logo if the page is unlisted or its card cannot be drawn. */
export const SHARE_PICTURE = {
  url: "https://res.cloudinary.com/dg3gyk0gu/image/upload/v1632239045/og-image-assets/egghead-og-image.png",
  width: 1200,
  height: 628,
  alt: "egghead.io",
};

export const CARD_SIZE = { width: 1200, height: 630 };
export function sharePicture(path: string, title: string) {
  const suffix = path === "/" ? "" : path.startsWith("/q/") ? "/q" : path;
  return { url: "https://egghead.io/api/share" + suffix, ...CARD_SIZE, alt: title };
}
