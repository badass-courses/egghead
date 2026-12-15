import { env } from '@/env.mjs'
import { inngest } from '@/inngest/inngest.server'
import { findVideoMuxAssetId } from '@/server/mux-captions'
import { signedMuxCaptionsUrl } from '@/server/mux-captions-signature'
import {
	addMuxCaptionsTrack,
	deleteMuxTrack,
	getMuxAsset,
	isOwnCaptionsTrack,
	renameMuxCaptionsTrack,
	sameTrackName,
	temporaryCaptionsName,
} from '@/server/mux-tracks'
import { NonRetriableError } from 'inngest'
import { z } from 'zod'

import { VIDEO_SRT_READY_EVENT } from '@coursebuilder/core/events/video'

/**
 * Puts a video's captions on its Mux asset when its SRT is ready. This
 * replaces `@coursebuilder/video-processing`'s `add-srt-mux-asset`, which is
 * filtered out of the core functions (`src/inngest/core-functions.ts`). That
 * one had two problems:
 * - it sent Mux an unsigned URL on a path the builder's proxy closes, so
 *   every fetch got a 401;
 * - it deleted the asset's caption track before adding the new one, so each
 *   failed fetch left the lesson with no captions.
 *
 * This one sends a signed, hour-long URL, adds the new track first, waits for
 * Mux to report it ready, and only then removes the old caption tracks. If
 * the new track errors or never gets ready, the old tracks stay, the new one
 * is removed, and `mux.captions.add-failed` is logged.
 */

export const MUX_CAPTIONS_FUNCTION_ID = 'egghead-mux-captions'

/** Asset checks before giving up, and the wait between them: 30 min in all. */
export const ASSET_WAIT_ATTEMPTS = 60
export const ASSET_WAIT = '30s'
/** Track checks before giving up, and the wait before each: 10 min in all. */
export const TRACK_WAIT_ATTEMPTS = 40
export const TRACK_WAIT = '15s'

const log = (
	level: 'info' | 'error',
	event: string,
	details: Record<string, unknown>,
) => console[level](JSON.stringify({ event, ...details }))

export const muxCaptions = inngest.createFunction(
	{
		id: MUX_CAPTIONS_FUNCTION_ID,
		name: 'Add signed captions to Mux asset',
		// One run per video: a new srt-ready cancels the run in progress, so the
		// newest SRT wins. (A concurrency limit wouldn't do: it doesn't count
		// runs that are sleeping.) A cancelled run's temporary track carries our
		// prefix, so the new run deletes it as ours once its own track is ready.
		singleton: { key: 'event.data.videoResourceId', mode: 'cancel' },
	},
	{ event: VIDEO_SRT_READY_EVENT },
	async ({ event, step, runId }) => {
		const parsed = z.string().min(1).safeParse(event.data.videoResourceId)
		if (!parsed.success) throw new NonRetriableError('No videoResourceId')
		const videoResourceId = parsed.data

		const assetId = await step.run('find the mux asset', () =>
			findVideoMuxAssetId(videoResourceId),
		)
		if (!assetId) return { status: 'no-mux-asset' }

		let assetReady = false
		for (let attempt = 0; attempt < ASSET_WAIT_ATTEMPTS; attempt++) {
			const status = await step.run(
				`check the mux asset ${attempt}`,
				async () => (await getMuxAsset(assetId))?.status ?? 'missing',
			)
			if (status === 'ready') {
				assetReady = true
				break
			}
			if (status === 'errored' || status === 'missing') {
				log('error', 'mux.captions.asset-unusable', {
					assetId,
					videoResourceId,
					status,
				})
				return { status: `asset-${status}` }
			}
			await step.sleep(`wait for the mux asset ${attempt}`, ASSET_WAIT)
		}
		if (!assetReady) {
			log('error', 'mux.captions.asset-not-ready', { assetId, videoResourceId })
			return { status: 'asset-not-ready' }
		}

		// Mux won't take a second "English" track while the old one exists, so the
		// new one goes in under a name unique to this run, and is renamed to
		// "English" once the old ones are gone. The name is the same on every
		// retry of the run, so a retry finds its own track instead of adding
		// another.
		const temporaryName = temporaryCaptionsName(runId)
		const added = await step.run('add the signed captions track', async () => {
			const asset = await getMuxAsset(assetId)
			if (!asset) throw new NonRetriableError('Mux asset disappeared')
			const earlier = asset.tracks.find(
				(track) => track.type === 'text' && sameTrackName(track.name, temporaryName),
			)
			const previousTrackIds = asset.tracks
				.filter((track) => isOwnCaptionsTrack(track) && track.id !== earlier?.id)
				.map((track) => track.id)
			if (earlier && earlier.status !== 'errored') {
				return { trackId: earlier.id, previousTrackIds }
			}
			// An errored track from an earlier attempt holds the name; clear it.
			if (earlier) await deleteMuxTrack(assetId, earlier.id)
			const url = signedMuxCaptionsUrl(
				env.NEXT_PUBLIC_URL,
				env.NEXTAUTH_SECRET,
				videoResourceId,
			)
			const trackId = await addMuxCaptionsTrack(assetId, url, temporaryName)
			return { trackId, previousTrackIds }
		})

		// A failed lookup counts as one more wait, not a step failure: retries
		// run out without cleanup or a log otherwise. If Mux never answers, the
		// add fails with reason lookup-failed once the bound is reached.
		let failure = 'timeout'
		for (let attempt = 0; attempt < TRACK_WAIT_ATTEMPTS; attempt++) {
			await step.sleep(`wait for the captions track ${attempt}`, TRACK_WAIT)
			const status = await step.run(
				`check the captions track ${attempt}`,
				async () => {
					try {
						return (
							(await getMuxAsset(assetId))?.tracks.find(
								(track) => track.id === added.trackId,
							)?.status ?? 'missing'
						)
					} catch {
						return 'lookup-failed'
					}
				},
			)
			if (status === 'lookup-failed') {
				failure = 'lookup-failed'
				continue
			}
			failure = 'timeout'
			if (status === 'ready') {
				// Only our own captions tracks: other languages and chapters stay. The
				// asset is read again here: a cancelled run's POST can land after our
				// snapshot, and its temporary track must go too.
				const removed = await step.run('remove the previous captions tracks', async () => {
					const asset = await getMuxAsset(assetId)
					if (!asset) throw new Error('Mux asset lookup came back empty')
					const ids = new Set([
						...added.previousTrackIds,
						...asset.tracks.filter(isOwnCaptionsTrack).map((track) => track.id),
					])
					ids.delete(added.trackId)
					for (const trackId of ids) await deleteMuxTrack(assetId, trackId)
					return ids.size
				})
				// The rename step throws on failure, so Inngest retries it (the PATCH
				// is idempotent). Only once its retries are spent does the step's
				// StepError reach here: the working track stays under its temporary
				// name, which the next run deletes as ours.
				try {
					await step.run('name the captions track English', () =>
						renameMuxCaptionsTrack(assetId, added.trackId),
					)
				} catch {
					await step.run('record the failed rename', async () => {
						log('error', 'mux.captions.rename-failed', {
							assetId,
							videoResourceId,
							trackId: added.trackId,
							removed,
						})
					})
					return { status: 'replaced-unrenamed', trackId: added.trackId }
				}
				await step.run('record the replacement', async () => {
					log('info', 'mux.captions.replaced', {
						assetId,
						videoResourceId,
						trackId: added.trackId,
						removed,
					})
				})
				return { status: 'replaced', trackId: added.trackId }
			}
			if (status === 'errored' || status === 'missing') {
				failure = status
				break
			}
		}

		// The old captions stay. Remove the new track, best effort, so a retry
		// doesn't stack broken tracks on the asset. Logged inside the step so
		// a replay doesn't log it twice.
		await step.run('remove the failed captions track', async () => {
			log('error', 'mux.captions.add-failed', {
				assetId,
				videoResourceId,
				trackId: added.trackId,
				reason: failure,
			})
			try {
				await deleteMuxTrack(assetId, added.trackId)
				return 'removed'
			} catch {
				log('error', 'mux.captions.remove-failed', {
					assetId,
					videoResourceId,
					trackId: added.trackId,
				})
				return 'remove-failed'
			}
		})
		return { status: 'add-failed', reason: failure }
	},
)
