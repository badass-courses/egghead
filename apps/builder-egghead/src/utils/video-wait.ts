/** After this long, the page says so and asks less often. */
export const SLOW_AFTER_MS = 10 * 60_000
const CHECK_MS = 5_000
const SLOW_CHECK_MS = 30_000

type Video = {
	state?: string | null
	transcript?: string | null
	createdAt?: Date | null
}

/** A transcript that was ordered again, and the one it should replace. */
export type Reprocess = {
	videoResourceId: string
	since: number
	transcript: string | null
}

/** Nothing more will come of this video. */
export const videoFailed = (video: Video | null | undefined) =>
	video?.state === 'errored' || video?.state === 'deleted'

const startOfWait = (
	{ videoResourceId, video, reprocess, openedAt }: VideoWaitOptions,
	transcript: string | null,
) => {
	if (!videoResourceId) return null
	// The upload job creates the row after the browser is done.
	if (!video) return { for: 'video' as const, since: openedAt }

	// The transcript is ordered with the video, so both waits start there.
	const created = video.createdAt?.getTime() ?? openedAt
	if (videoFailed(video)) return null
	if (video.state !== 'ready') return { for: 'video' as const, since: created }
	if (
		reprocess?.videoResourceId === videoResourceId &&
		reprocess.transcript === transcript
	) {
		return { for: 'transcript' as const, since: reprocess.since }
	}
	return transcript ? null : { for: 'transcript' as const, since: created }
}

type VideoWaitOptions = {
	videoResourceId: string | null | undefined
	video: Video | null | undefined
	reprocess: Reprocess | null
	/** When the page first had this video. */
	openedAt: number
	now: number
}

/**
 * What the editor is still waiting for, whether that is taking longer than
 * usual, and how often to ask again. Nothing tells the page when it is done.
 */
export function videoWait(options: VideoWaitOptions) {
	const wait = startOfWait(options, options.video?.transcript || null)
	if (!wait) return { waitingFor: null, slow: false, checkEvery: false as const }

	const slow = options.now - wait.since >= SLOW_AFTER_MS
	return {
		waitingFor: wait.for,
		slow,
		checkEvery: slow ? SLOW_CHECK_MS : CHECK_MS,
	}
}
