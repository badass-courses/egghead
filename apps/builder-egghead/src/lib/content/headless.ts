/** Device publishing uses the native writers, search index and staff sign-in together. */
export function headlessPublishingEnabled() {
  return (
    process.env.BUILDER_HEADLESS_PUBLISHING === "true" &&
    process.env.BUILDER_CB_POSTS === "true" &&
    process.env.BUILDER_CB_INDEX === "true" &&
    process.env.EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN === "true"
  );
}
