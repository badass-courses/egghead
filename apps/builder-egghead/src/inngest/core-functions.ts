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

/** The CourseBuilder core functions the builder registers. */
export const builderCoreFunctions = courseBuilderCoreFunctions.filter(
	({ config }) => !REPLACED_CORE_FUNCTION_IDS.has(config.id),
)
