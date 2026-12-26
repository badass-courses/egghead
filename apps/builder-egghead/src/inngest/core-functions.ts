import { courseBuilderCoreFunctions } from '@coursebuilder/server'

/**
 * `@coursebuilder/video-processing`'s caption step, which the builder
 * replaces with `src/inngest/functions/mux-captions.ts`: it sends Mux an
 * unsigned URL the proxy closes, and deletes the old captions first.
 * test/content/mux-captions.test.ts pins that no remaining core function
 * listens for the SRT-ready event, so a package bump that renames or re-adds
 * it fails the test instead of running alongside ours.
 */
export const REPLACED_CORE_FUNCTION_IDS = new Set(['add-srt-mux-asset'])

/**
 * CourseBuilder's AI jobs. A finished transcript asks for an SEO description,
 * and `resource-chat` gets one from the model and sends it over the
 * live-update service. That service has shut down, and the builder never saved
 * the answer, so running them would only fail a job after each upload.
 */
export const LIVE_UPDATE_ONLY_FUNCTION_IDS = new Set([
	'auto-generate-post-seo-description',
	'resource-chat',
])

/** The CourseBuilder core functions the builder registers. */
export const builderCoreFunctions = courseBuilderCoreFunctions.filter(
	({ config }) =>
		!REPLACED_CORE_FUNCTION_IDS.has(config.id) &&
		!LIVE_UPDATE_ONLY_FUNCTION_IDS.has(config.id),
)
