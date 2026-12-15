import { z } from 'zod'

/**
 * Captions backfill: re-transcribe published videos that have no captions in
 * Mux, so each gets `fields.srt` and then a Mux caption track.
 *
 * Each order goes to Deepgram through the builder's own provider
 * (`deepgramTranscriptProvider`), with the signed callback. It does not send
 * `video/resource-created`, which would also run the builder's Rails
 * `UPDATE lessons` sync. Deepgram's callback then does what an upload does:
 * it writes `fields.transcript`, `srt` and `wordLevelSrt` and sends
 * `video/srt-ready`. It also sends `video/transcript-ready`, which for a
 * parent with no description asks the resource chat for an SEO description:
 * one LLM call, streamed to a party room, not written anywhere. The report
 * counts those.
 *
 * Inputs are ids files, not a query: the queue (`cbParent`, `durationS`) and
 * the parent-to-video map (`parent`, `videoResource`). The dry run reads and
 * counts. `--apply` orders at most `limit` videos, at most
 * `ORDER_CONCURRENCY` at once, and never one that already has `fields.srt`.
 * Videos with no MP4 static rendition are listed, not fixed: adding one is a
 * Mux write.
 *
 * The I/O sits behind `BackfillPorts`, so these rules are tested without a
 * database; `scripts/captions-deepgram-backfill.ts` wires the real ones.
 */

export const ORDER_CONCURRENCY = 5

export const QueueSchema = z.array(
	z
		.object({
			cbParent: z.string().min(1),
			durationS: z.number().nonnegative(),
		})
		.passthrough(),
)

export const ParentedSchema = z.array(
	z
		.object({
			videoResource: z.string().min(1),
			parent: z.string().min(1),
		})
		.passthrough(),
)

export type Target = { videoResource: string; parent: string; durationS: number }

/** What the CourseBuilder database says about one target. */
export type CbVideo = {
	/** The video resource exists, is a videoResource and is not deleted. */
	live: boolean
	/** The parent links to this video resource. */
	linked: boolean
	/** `fields.srt` is a non-empty string. */
	hasSrt: boolean
	muxAssetId: string | null
	/** The parent has a non-empty `fields.description`. */
	parentHasDescription: boolean
}

export type MuxMedia =
	| { kind: 'ready'; mediaUrl: string }
	| {
			kind:
				| 'no-asset'
				| 'not-ready'
				| 'no-public-playback'
				| 'no-static-rendition'
	  }

export type BackfillPorts = {
	/** Keyed by video resource id. */
	readCb: (targets: readonly Target[]) => Promise<Map<string, CbVideo>>
	readMuxMedia: (muxAssetId: string) => Promise<MuxMedia>
	/**
	 * Re-reads one video right before its order: an SRT may have landed (an
	 * editor's upload or re-transcribe) since the first read.
	 */
	recheck: (videoResourceId: string) => Promise<'ok' | 'has-srt' | 'gone'>
	/** Orders one transcript; throws when Deepgram refuses it. */
	orderTranscript: (videoResourceId: string, mediaUrl: string) => Promise<void>
}

/** What `--apply` needs; checked before anything is read or ordered. */
export type ApplyConfig = {
	apiKey: string
	coursebuilderUrl: string
	callbackSecret: string
}

/**
 * The apply configuration from the environment, or an error naming every
 * missing variable, so a run never starts half-configured and then fails
 * each order one at a time.
 */
export function applyConfigFromEnv(
	env: Readonly<Record<string, string | undefined>>,
): ApplyConfig {
	const names = ['DEEPGRAM_API_KEY', 'COURSEBUILDER_URL', 'NEXTAUTH_SECRET'] as const
	const missing = names.filter((name) => !env[name]?.trim())
	const apiKey = env['DEEPGRAM_API_KEY']
	const coursebuilderUrl = env['COURSEBUILDER_URL']
	const callbackSecret = env['NEXTAUTH_SECRET']
	if (missing.length > 0 || !apiKey || !coursebuilderUrl || !callbackSecret) {
		throw new Error(
			`--apply needs ${missing.join(', ')}: nothing was read or ordered`,
		)
	}
	return { apiKey, coursebuilderUrl: builderOrigin(coursebuilderUrl), callbackSecret }
}

/**
 * The builder's origin, from a URL that is exactly that: https, a host, and
 * no credentials, path, query or fragment. The callback URL is built on it,
 * so anything else would send Deepgram somewhere the webhook doesn't answer.
 */
function builderOrigin(value: string) {
	const refuse = (why: string) =>
		new Error(
			`--apply needs COURSEBUILDER_URL to be the builder's https origin (${why}): nothing was read or ordered`,
		)
	let url: URL
	try {
		url = new URL(value.trim())
	} catch {
		throw refuse('not a URL')
	}
	if (url.protocol !== 'https:') throw refuse('not https')
	if (!url.hostname) throw refuse('no host')
	if (url.username || url.password) throw refuse('has credentials')
	if (url.pathname !== '/' || url.search || url.hash) {
		throw refuse('has a path, query or fragment')
	}
	return url.origin
}

/** Non-zero when any order failed, so a wrapper or shell notices. */
export const exitCodeFor = (report: BackfillReport) =>
	report.orderFailed > 0 ? 1 : 0

export type SkipReason =
	| 'video-missing'
	| 'not-linked'
	| 'already-has-srt'
	| 'no-mux-asset'
	| 'mux-asset-missing'
	| 'mux-not-ready'
	| 'no-public-playback'
	| 'no-static-rendition'

export type BackfillReport = {
	mode: 'dry-run' | 'apply'
	rows: number
	/** Distinct videos the queue maps to. */
	mapped: number
	unmapped: number
	/** Queue rows whose video an earlier row already targets. */
	duplicates: number
	skipped: Record<SkipReason, number>
	orderable: number
	minutes: { all: number; orderable: number; ordered: number }
	/** Orderable videos whose parent has no description: one SEO LLM call each. */
	seoCalls: number
	limit: number | null
	ordered: number
	orderFailed: number
	/** Ids and reasons only. */
	lists: {
		/** Every video not ordered, with why: the same reasons as `skipped`. */
		unorderable: { videoResource: string; reason: SkipReason }[]
		ordered: string[]
		orderFailed: string[]
	}
}

const minutes = (seconds: number) => Math.round((seconds / 60) * 10) / 10

/** Runs `work` over `items`, never more than `limit` at once. */
export async function forEachBounded<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
) {
	let next = 0
	const lane = async () => {
		while (next < items.length) {
			const item = items[next]
			next += 1
			if (item !== undefined) await work(item)
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, () => lane()),
	)
}

/** Joins the queue to its video resources; a parent with none is unmapped. */
export function targetsFrom(queueInput: unknown, parentedInput: unknown) {
	const queue = QueueSchema.parse(queueInput)
	const videoByParent = new Map(
		ParentedSchema.parse(parentedInput).map((row) => [
			row.parent,
			row.videoResource,
		]),
	)
	// One target per video: two parents can share a video, and ordering it
	// twice would race two transcripts onto one row. The first parent wins.
	const targets: Target[] = []
	const seen = new Set<string>()
	let unmapped = 0
	let duplicates = 0
	for (const row of queue) {
		const videoResource = videoByParent.get(row.cbParent)
		if (!videoResource) unmapped += 1
		else if (seen.has(videoResource)) duplicates += 1
		else {
			seen.add(videoResource)
			targets.push({ videoResource, parent: row.cbParent, durationS: row.durationS })
		}
	}
	return { rows: queue.length, targets, unmapped, duplicates }
}

/** Mux's older, quality-named static renditions, smallest first. */
const LEGACY_RENDITIONS = [
	'low.mp4',
	'medium.mp4',
	'high.mp4',
	'capped-1080p.mp4',
	'highest.mp4',
]

/**
 * How small a static rendition is, lower first: `audio.m4a`, then the
 * resolution names (`270p.mp4` up to `2160p.mp4`) by height, then the legacy
 * quality names, then any other `.m4a` or `.mp4`. Anything else is not
 * something Deepgram should fetch: null.
 */
export function renditionRank(name: string): number | null {
	if (name === 'audio.m4a') return 0
	const resolution = /^(\d{3,4})p\.mp4$/.exec(name)
	if (resolution) return 1 + Number(resolution[1]) / 10_000
	const legacy = LEGACY_RENDITIONS.indexOf(name)
	if (legacy >= 0) return 2 + legacy / 10
	return /\.(?:m4a|mp4)$/.test(name) ? 3 : null
}

const MuxAssetMediaSchema = z.object({
	status: z.string(),
	playback_ids: z
		.array(z.object({ id: z.string(), policy: z.string() }))
		.nullish(),
	static_renditions: z
		.object({
			status: z.string().optional(),
			files: z
				.array(z.object({ name: z.string(), status: z.string().optional() }))
				.nullish(),
		})
		.nullish(),
})

/**
 * A public MP4 or M4A URL for a Mux asset (`data` of `GET /assets/:id`), or
 * why there is none. Handles both static rendition shapes: per-file status,
 * and the older single status for all files.
 */
export function muxMediaFor(asset: unknown): MuxMedia {
	const parsed = MuxAssetMediaSchema.safeParse(asset)
	if (!parsed.success || parsed.data.status !== 'ready') {
		return { kind: 'not-ready' }
	}
	const playbackId = parsed.data.playback_ids?.find(
		(p) => p.policy === 'public',
	)?.id
	if (!playbackId) return { kind: 'no-public-playback' }
	const renditions = parsed.data.static_renditions
	const files = renditions?.files ?? []
	const name = files
		.filter((file) => (file.status ?? renditions?.status) === 'ready')
		.flatMap((file) => {
			const rank = renditionRank(file.name)
			return rank === null ? [] : [{ name: file.name, rank }]
		})
		.sort((a, b) => a.rank - b.rank)[0]?.name
	if (name) {
		return {
			kind: 'ready',
			mediaUrl: `https://stream.mux.com/${encodeURIComponent(playbackId)}/${name}`,
		}
	}
	const preparing =
		renditions?.status === 'preparing' ||
		files.some((file) => file.status === 'preparing')
	return { kind: preparing ? 'not-ready' : 'no-static-rendition' }
}

/**
 * An `orderTranscript` port over the builder's provider. Deepgram answers an
 * accepted callback request with a `request_id`; anything else is a refusal.
 */
export function orderWith(provider: {
	initiateTranscription: (options: {
		mediaUrl: string
		resourceId: string
	}) => Promise<unknown>
}) {
	return async (videoResourceId: string, mediaUrl: string) => {
		const response = await provider.initiateTranscription({
			mediaUrl,
			resourceId: videoResourceId,
		})
		const requestId =
			typeof response === 'object' && response !== null
				? Reflect.get(response, 'request_id')
				: undefined
		if (typeof requestId !== 'string' || requestId === '') {
			throw new Error('Deepgram did not accept the transcription request')
		}
	}
}

const MUX_SKIP: Record<Exclude<MuxMedia['kind'], 'ready'>, SkipReason> = {
	'no-asset': 'mux-asset-missing',
	'not-ready': 'mux-not-ready',
	'no-public-playback': 'no-public-playback',
	'no-static-rendition': 'no-static-rendition',
}

export async function runBackfill(
	queueInput: unknown,
	parentedInput: unknown,
	ports: BackfillPorts,
	options: { apply: boolean; limit?: number },
): Promise<BackfillReport> {
	const limit = options.limit ?? null
	if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
		throw new Error('--limit must be a positive whole number')
	}
	const { rows, targets, unmapped, duplicates } = targetsFrom(
		queueInput,
		parentedInput,
	)
	const report: BackfillReport = {
		mode: options.apply ? 'apply' : 'dry-run',
		rows,
		mapped: targets.length,
		unmapped,
		duplicates,
		skipped: {
			'video-missing': 0,
			'not-linked': 0,
			'already-has-srt': 0,
			'no-mux-asset': 0,
			'mux-asset-missing': 0,
			'mux-not-ready': 0,
			'no-public-playback': 0,
			'no-static-rendition': 0,
		},
		orderable: 0,
		minutes: {
			all: minutes(targets.reduce((sum, t) => sum + t.durationS, 0)),
			orderable: 0,
			ordered: 0,
		},
		seoCalls: 0,
		limit,
		ordered: 0,
		orderFailed: 0,
		lists: { unorderable: [], ordered: [], orderFailed: [] },
	}
	const skip = (videoResource: string, reason: SkipReason) => {
		report.skipped[reason] += 1
		report.lists.unorderable.push({ videoResource, reason })
	}

	const cb = await ports.readCb(targets)
	const withAsset: { target: Target; muxAssetId: string; seo: boolean }[] = []
	for (const target of targets) {
		const video = cb.get(target.videoResource)
		const id = target.videoResource
		if (!video?.live) skip(id, 'video-missing')
		else if (!video.linked) skip(id, 'not-linked')
		else if (video.hasSrt) skip(id, 'already-has-srt')
		else if (!video.muxAssetId) skip(id, 'no-mux-asset')
		else {
			withAsset.push({
				target,
				muxAssetId: video.muxAssetId,
				seo: !video.parentHasDescription,
			})
		}
	}

	const orderable: { target: Target; mediaUrl: string; seo: boolean }[] = []
	const media = new Map<string, MuxMedia>()
	await forEachBounded(withAsset, ORDER_CONCURRENCY, async ({ muxAssetId }) => {
		media.set(muxAssetId, await ports.readMuxMedia(muxAssetId))
	})
	for (const item of withAsset) {
		const found = media.get(item.muxAssetId) ?? { kind: 'no-asset' as const }
		if (found.kind === 'ready') {
			orderable.push({ target: item.target, mediaUrl: found.mediaUrl, seo: item.seo })
		} else {
			skip(item.target.videoResource, MUX_SKIP[found.kind])
		}
	}
	report.orderable = orderable.length
	report.minutes.orderable = minutes(
		orderable.reduce((sum, o) => sum + o.target.durationS, 0),
	)
	report.seoCalls = orderable.filter((o) => o.seo).length
	if (!options.apply) return report

	const batch = limit === null ? orderable : orderable.slice(0, limit)
	let orderedSeconds = 0
	await forEachBounded(batch, ORDER_CONCURRENCY, async ({ target, mediaUrl }) => {
		try {
			const now = await ports.recheck(target.videoResource)
			if (now === 'has-srt') {
				skip(target.videoResource, 'already-has-srt')
				return
			}
			if (now === 'gone') {
				skip(target.videoResource, 'video-missing')
				return
			}
			await ports.orderTranscript(target.videoResource, mediaUrl)
			report.ordered += 1
			orderedSeconds += target.durationS
			report.lists.ordered.push(target.videoResource)
		} catch {
			report.orderFailed += 1
			report.lists.orderFailed.push(target.videoResource)
		}
	})
	report.minutes.ordered = minutes(orderedSeconds)
	return report
}

/** The counts only: what the script prints. */
export function summarize(report: BackfillReport) {
	const { lists, ...counts } = report
	return {
		...counts,
		listed: {
			unorderable: lists.unorderable.length,
			ordered: lists.ordered.length,
			orderFailed: lists.orderFailed.length,
		},
	}
}
