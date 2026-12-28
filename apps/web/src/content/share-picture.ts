/**
 * What a shared link shows on Slack or X, for example. Every public page with tags for sharing
 * has egghead's own picture, except a shared learning profile, which draws its own. This one says
 * nothing about a lesson, so it can't show what a paid one keeps back.
 *
 * Next replaces a page's `openGraph` as a whole, so each page that has one names this itself.
 * From `images` it also makes the tags for X, with the large card.
 */
export const SHARE_PICTURE = {
  url: "https://res.cloudinary.com/dg3gyk0gu/image/upload/v1632239045/og-image-assets/egghead-og-image.png",
  width: 1200,
  height: 628,
  alt: "egghead.io",
};
