import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { and, eq, isNull } from 'drizzle-orm'

import { verifyMuxCaptions } from './mux-captions-signature'

/**
 * Serving a video's captions to Mux. CourseBuilder's own
 * `/api/coursebuilder/srt/internal` answers any id or slug with no
 * credentials, so the proxy keeps it closed; this route answers only a signed
 * URL (see `mux-captions-signature.ts`), for exactly one live video resource,
 * and returns nothing but its SRT.
 */

/** A live video resource's row, by exact id: never by slug, never another type. */
async function findVideoFields(videoResourceId: string) {
	const row = await db.query.contentResource.findFirst({
		where: and(
			eq(contentResource.id, videoResourceId),
			eq(contentResource.type, 'videoResource'),
			isNull(contentResource.deletedAt),
		),
		columns: { fields: true },
	})
	return row?.fields ?? null
}

const nonEmptyString = (value: unknown) =>
	typeof value === 'string' && value.length > 0 ? value : null

/** The video's stored SRT, or null for no such video or no captions. */
export async function findVideoSrt(videoResourceId: string) {
	return nonEmptyString((await findVideoFields(videoResourceId))?.['srt'])
}

/** The video's Mux asset id, or null for no such video or no asset yet. */
export async function findVideoMuxAssetId(videoResourceId: string) {
	return nonEmptyString((await findVideoFields(videoResourceId))?.['muxAssetId'])
}

const notFound = () =>
	new Response('Not found', {
		status: 404,
		headers: { 'Cache-Control': 'no-store' },
	})

/**
 * The caption route's response. Every refusal is the same 404, so a caller
 * can't tell a bad signature from a missing video; the reason is logged.
 */
export async function serveMuxCaptions(
	requestUrl: string,
	secret: string | undefined,
	lookup: (videoResourceId: string) => Promise<string | null> = findVideoSrt,
	nowSeconds?: number,
) {
	const params = new URL(requestUrl).searchParams
	const videoResourceId = params.get('videoResourceId')
	if (
		!videoResourceId ||
		!verifyMuxCaptions(
			secret,
			videoResourceId,
			params.get('sig'),
			params.get('exp'),
			nowSeconds,
		)
	) {
		console.warn(
			JSON.stringify({
				event: 'mux.captions.refused',
				reason: secret ? 'missing, invalid or expired signature' : 'no secret configured',
			}),
		)
		return notFound()
	}
	const srt = await lookup(videoResourceId)
	if (!srt) return notFound()
	return new Response(srt, {
		status: 200,
		headers: {
			'Content-Type': 'text/plain; charset=utf-8',
			'Cache-Control': 'no-store',
		},
	})
}
