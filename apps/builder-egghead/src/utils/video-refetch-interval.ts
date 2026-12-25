const VIDEO_REFETCH_MS = 5_000

/**
 * How often to ask again about a video that is still uploading or processing.
 * Nothing tells the page when it is done. A video with no row yet counts as
 * unfinished: the upload job creates the row after the browser is done.
 */
export function videoRefetchInterval(
	videoResourceId: string | null | undefined,
	video: { state?: string | null } | null | undefined,
) {
	if (!videoResourceId) return false
	return video?.state === 'ready' || video?.state === 'errored'
		? false
		: VIDEO_REFETCH_MS
}
