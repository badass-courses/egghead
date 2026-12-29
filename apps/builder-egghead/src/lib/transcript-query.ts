import 'server-only'

import { revalidateTag } from 'next/cache'
import { courseBuilderAdapter, db } from '@/db'
import { contentResource, contentResourceResource } from '@/db/schema'
import type { AppAbility } from '@/ability'
import { subject } from '@casl/ability'
import { createHash } from 'node:crypto'
import type { ContentAudit } from '@egghead/core/content'
import { ContentFailure } from '@egghead/core/contracts/content'
import { headlessPublishingEnabled } from './content/headless'
import { recordPostWrite } from './posts/post-audit'
import { inngest } from '@/inngest/inngest.server'
import { getServerAuthSession } from '@/server/auth'
import {
	canEditVideoThroughPosts,
	findStoredParentPosts,
	findStoredVideo,
} from '@/server/video-parent-access'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { VIDEO_RESOURCE_CREATED_EVENT, VIDEO_SRT_READY_EVENT } from '@coursebuilder/core/events/video'
import { VIDEO_TRANSCRIPT_READY_EVENT } from '@coursebuilder/core/events/video'
import {
	srtFromTranscriptResult,
	transcriptAsParagraphsWithTimestamps,
	wordLevelSrtFromTranscriptResult,
} from '@coursebuilder/core/providers/deepgram'

import { DeepgramResponseSchema, type DeepgramResults } from './transcript-deepgram-response'

/**
 * Server-only. The transcript editor's action lives in ./transcript-actions,
 * so getTranscript and the writer get no Next action id.
 */

export async function getTranscript(videoResourceId?: string | null) {
	if (!videoResourceId) {
		return null
	}
	const query = sql`
    SELECT
      JSON_EXTRACT (${contentResource.fields}, "$.transcript") AS transcript
    FROM
      ${contentResource}
    WHERE
      type = 'videoResource'
      AND id = ${videoResourceId};
 `
	return db
		.execute(query)
		.then((result) => {
			return (result.rows[0] as { transcript: string | null })?.transcript
		})
		.catch((error) => {
			return error
		})
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Row = typeof contentResource.$inferSelect
type Edit = { version: string; audit: ContentAudit }

const unavailable = (message: string) =>
	new ContentFailure({ code: 'TranscriptUnavailable', message })
const unauthorized = () => new ContentFailure({ code: 'Unauthorized', message: 'Unauthorized' })

async function checkedVideo(tx: Transaction, ability: AppAbility, id: string, restart = false) {
	const [video] = await tx.select().from(contentResource)
		.where(and(eq(contentResource.id, id), eq(contentResource.type, 'videoResource'), isNull(contentResource.deletedAt)))
		.for('update')
	const restrictDetails = headlessPublishingEnabled() && ability.cannot('manage', 'all')
	if (!video || video.id !== id || video.fields?.state === 'deleted')
		throw restrictDetails ? unauthorized() : unavailable('Video not found.')
	const links = await tx.select({ post: contentResource }).from(contentResourceResource)
		.innerJoin(contentResource, eq(contentResource.id, contentResourceResource.resourceOfId))
		.where(and(eq(contentResourceResource.resourceId, id), eq(contentResource.type, 'post'),
			isNull(contentResourceResource.deletedAt), isNull(contentResource.deletedAt)))
		.for('update')
	const posts = links.map(({ post }) => post).filter((post) => post.fields?.state !== 'deleted')
	const editable = canEditVideoThroughPosts(ability, posts)
	if (restrictDetails && !editable) throw unauthorized()
	if (restart) {
		if (posts.length !== 1)
			throw new ContentFailure({
				code: 'VideoParentConflict',
				message: posts.length ? 'The video must belong to exactly one post.' : 'The video has no post.',
			})
		if (ability.cannot('manage', subject('Content', { ...posts[0]!, resources: null })))
			throw unauthorized()
	}
	if (!editable) throw unauthorized()
	return { video, posts }
}

async function storeFields(tx: Transaction, row: Row, fields: Record<string, unknown>) {
	await tx.update(contentResource).set({ fields: { ...row.fields, ...fields } })
		.where(eq(contentResource.id, row.id))
}

async function auditPosts(tx: Transaction, posts: Row[], audit?: ContentAudit) {
	if (audit)
		for (const post of posts) await storeFields(tx, post, recordPostWrite(post.fields, audit))
}

export async function restartTranscript(
	ability: AppAbility,
	videoResourceId: string,
	userId: string,
	audit?: ContentAudit,
) {
	if (ability.cannot('create', 'Content')) throw unauthorized()
	const playback = await db.transaction(async (tx) => {
		const { video, posts } = await checkedVideo(tx, ability, videoResourceId, true)
		const id = video.fields?.muxPlaybackId
		if (!id || typeof id !== 'string') throw unavailable('Wait for the video to finish processing.')
		await auditPosts(tx, posts, audit)
		return id
	})
	try {
		await inngest.send({
			name: VIDEO_RESOURCE_CREATED_EVENT,
			data: {
				videoResourceId,
				originalMediaUrl: `https://stream.mux.com/${encodeURIComponent(playback)}/low.mp4?download=${encodeURIComponent(videoResourceId)}`,
			},
			user: { id: userId },
		})
	} catch (error) {
		const cause = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
			? error.name : 'UnknownError'
		console.error(JSON.stringify({ event: 'transcript_restart_unconfirmed', cause }))
		throw new ContentFailure({
			code: 'StoreUnavailable',
			message: 'The queue did not confirm the transcription. Wait a few minutes and call get_transcript. ' +
				'If the version is unchanged or there is still no transcript, call redo_transcript again.',
		})
	}
	return { videoResourceId, queued: true }
}

const view = (videoResourceId: string, transcript: string, results: DeepgramResults) => ({
	videoResourceId,
	transcript,
	version: createHash('sha256').update(JSON.stringify([videoResourceId, transcript, results])).digest('hex'),
})

async function currentTranscript(tx: Transaction, ability: AppAbility, id: string) {
	const { video, posts } = await checkedVideo(tx, ability, id)
	const rawId = `raw-transcript-${id}`
	const [raw] = await tx.select().from(contentResource)
		.where(and(eq(contentResource.id, rawId), eq(contentResource.type, 'raw-transcript'), isNull(contentResource.deletedAt)))
		.for('update')
	const parsed = DeepgramResponseSchema.safeParse(raw?.fields)
	const text = video.fields?.transcript
	if (!raw || raw.id !== rawId || !parsed.success || typeof text !== 'string')
		throw unavailable('No editable transcript yet. Wait for processing or request redo_transcript.')
	const { deepgramResults } = parsed.data
	return { video, raw, posts, deepgramResults, current: view(id, text, deepgramResults) }
}

export function readTranscript(ability: AppAbility, id: string, timestamps = false) {
	return db.transaction(async (tx) => {
		const { current, deepgramResults } = await currentTranscript(tx, ability, id)
		return { ...current, ...(timestamps && { deepgramResults }) }
	})
}

// The renderer uses the first alternative for both the page and the captions.
function captionsMatchPage(results: DeepgramResults) {
	const alternative = results.channels[0]?.alternatives[0]
	if (!alternative) return false
	const normalize = (value: string) => value.trim().replace(/\s+/g, ' ')
	const captions = alternative.words.map((word) => word.punctuated_word).join(' ')
	const page = alternative.paragraphs?.paragraphs
		.flatMap((paragraph) => paragraph.sentences.map((sentence) => sentence.text))
		.join(' ') ?? alternative.transcript
	return normalize(captions) === normalize(page)
}

type Span = { start: number; end: number }

function timeGroups(results: DeepgramResults) {
	const groups: Span[][] = []
	for (const { alternatives } of results.channels) {
		for (const { words, paragraphs } of alternatives) {
			groups.push(words, paragraphs?.paragraphs.flatMap(({ sentences }) => sentences) ?? [])
		}
	}
	groups.push(results.utterances)
	for (const { words } of results.utterances) groups.push(words)
	return groups
}

function checkTimes(results: DeepgramResults, stored: DeepgramResults, duration: unknown) {
	const original = timeGroups(stored)
	const proposed = timeGroups(results)
	// An editor can correct spelling without having to repair old timing.
	if (original.length === proposed.length && proposed.every((spans, index) => {
		const previous = original[index]
		return spans.length === previous?.length && spans.every(({ start, end }, i) =>
			start === previous[i]?.start && end === previous[i]?.end)
	})) return

	let limit = typeof duration === 'number' && Number.isFinite(duration) ? duration : 0
	for (const spans of original)
		for (const { end } of spans) limit = Math.max(limit, end)
	for (const spans of proposed) {
		let previous = { start: 0, end: 0 }
		for (const item of spans) {
			const { start, end } = item
			if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end > limit ||
				start < previous.start || end < previous.end) throw invalidTranscript()
			previous = item
		}
	}
}

function checkText(results: DeepgramResults) {
	if (!results.channels.length) throw invalidTranscript()
	for (const { alternatives } of results.channels) {
		if (!alternatives.length) throw invalidTranscript()
		for (const { words, transcript, paragraphs } of alternatives) {
			if (!transcript.trim() || !words.some((word) => word.punctuated_word.trim()))
				throw invalidTranscript()
			if (paragraphs && !paragraphs.paragraphs.some(({ sentences }) =>
				sentences.some((line) => line.text.trim()))) throw invalidTranscript()
		}
	}
}

const invalidTranscript = () => new ContentFailure({
	code: 'InvalidTranscript',
	message: 'Start with get_transcript with timestamps. Supply nonempty punctuated_word and sentence text, with ordered times within the video.',
})

export async function updateTranscriptForCaller(rawId: unknown, rawResponse: unknown) {
	const id = z.string().min(1).safeParse(rawId)
	if (!id.success) throw new Error('Invalid transcript update')
	const { session, ability } = await getServerAuthSession()
	if (!session?.user) throw new Error('Unauthorized')
	await saveTranscript(ability, id.data, rawResponse)
}

function renderTranscript(results: DeepgramResults) {
	return {
		srt: srtFromTranscriptResult(results),
		wordLevelSrt: wordLevelSrtFromTranscriptResult(results),
		transcript: transcriptAsParagraphsWithTimestamps(results),
	}
}

/** The editor and the device use the same words for the transcript and both caption formats. */
export async function saveTranscript(
	ability: AppAbility,
	requestedId: string,
	input: unknown,
	edit?: Edit,
) {
	const parsed = DeepgramResponseSchema.safeParse(input)
	if (!parsed.success) {
		if (edit) throw invalidTranscript()
		throw new Error('Invalid transcript update')
	}
	const { deepgramResults } = parsed.data
	async function save() {
		if (edit || headlessPublishingEnabled()) {
			return db.transaction(async (tx) => {
				const { video, posts, raw, current, deepgramResults: stored } = await currentTranscript(tx, ability, requestedId)
				if (edit && current.version !== edit.version)
					throw new ContentFailure({ code: 'Conflict', message: 'Transcript changed. Read get_transcript again.' })
				checkText(deepgramResults)
				checkTimes(deepgramResults, stored, video.fields?.duration)
				if (!captionsMatchPage(deepgramResults) && captionsMatchPage(stored))
					throw new ContentFailure({
						code: 'InvalidTranscript',
						message: 'The captions and page text disagree. Correct punctuated_word in words and sentence text in paragraphs before saving.',
					})
				const fields = renderTranscript(deepgramResults)
				if (!fields.transcript.trim() || !fields.srt.trim() || !fields.wordLevelSrt.trim()) throw invalidTranscript()
				await storeFields(tx, raw, { deepgramResults })
				await storeFields(tx, video, fields)
				await auditPosts(tx, posts, edit?.audit)
				return { videoResourceId: video.id, ...fields }
			})
		}
		const video = await findStoredVideo(requestedId)
		if (!video) throw new Error('Video resource not found.')
		if (!canEditVideoThroughPosts(ability, await findStoredParentPosts(video.id)))
			throw new Error('Unauthorized')
		const fields = renderTranscript(deepgramResults)
		await courseBuilderAdapter.updateContentResourceFields({
			id: `raw-transcript-${video.id}`, fields: { deepgramResults },
		})
		await courseBuilderAdapter.updateContentResourceFields({ id: video.id, fields })
		return { videoResourceId: video.id, ...fields }
	}
	const { videoResourceId, transcript, srt, wordLevelSrt } = await save()
	try {
		await inngest.send({ name: VIDEO_TRANSCRIPT_READY_EVENT, data: { videoResourceId } })
		if (srt && wordLevelSrt)
			await inngest.send({ name: VIDEO_SRT_READY_EVENT, data: { videoResourceId } })
		revalidateTag('posts', 'max')
	} catch (error) {
		if (!edit) throw error
		throw new ContentFailure({
			code: 'TranscriptSavedIncomplete', id: videoResourceId,
			message: 'Transcript saved. Read it again and resubmit with the new version to refresh captions.',
		})
	}
	return view(videoResourceId, transcript, deepgramResults)
}
