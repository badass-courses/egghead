import { z } from 'zod'

/**
 * The few Mux Video API calls the captions step needs, parsed at the
 * boundary. Credentials are read per call, as the CourseBuilder Mux helpers
 * read them.
 */

const MUX_API = 'https://api.mux.com/video/v1'

const MuxTrackSchema = z.object({
	id: z.string(),
	type: z.string(),
	status: z.string().optional(),
	name: z.string().optional(),
	text_type: z.string().optional(),
	language_code: z.string().optional(),
})
export type MuxTrack = z.infer<typeof MuxTrackSchema>

/**
 * Track names. Mux requires a text track's name to be unique on its asset,
 * compared case-insensitively and trimmed, across every status (preparing
 * and errored too). So a new track can't be added as "English" while the old
 * one exists: it goes in under a temporary name, unique to the run, and is
 * renamed once the old one is gone.
 */
export const CAPTIONS_TRACK_NAME = 'English'
const TEMPORARY_PREFIX = 'English (updating'
const CAPTIONS_LANGUAGE = 'en-US'

const nameKey = (name: string | undefined) => (name ?? '').trim().toLowerCase()

/** Two track names as Mux compares them. */
export const sameTrackName = (a: string | undefined, b: string | undefined) =>
	nameKey(a) === nameKey(b)

/** The temporary name for one run: the same on every retry of that run. */
export const temporaryCaptionsName = (runKey: string) =>
	`${TEMPORARY_PREFIX} ${runKey.replace(/[^A-Za-z0-9]/g, '').slice(-12) || 'run'})`

/**
 * A captions track this code owns: English subtitles named "English" or with
 * our temporary prefix. Other languages, chapters and anything else stay.
 */
export function isOwnCaptionsTrack(track: MuxTrack) {
	const name = nameKey(track.name)
	return (
		track.type === 'text' &&
		track.text_type === 'subtitles' &&
		/^en(?:-|$)/i.test(track.language_code ?? '') &&
		(name === nameKey(CAPTIONS_TRACK_NAME) ||
			name.startsWith(nameKey(TEMPORARY_PREFIX)))
	)
}

const MuxAssetSchema = z.object({
	id: z.string(),
	status: z.string(),
	tracks: z.array(MuxTrackSchema).nullish(),
})
export type MuxAsset = { id: string; status: string; tracks: MuxTrack[] }

const headers = () => ({
	Authorization: `Basic ${Buffer.from(
		`${process.env['MUX_ACCESS_TOKEN_ID'] ?? ''}:${process.env['MUX_SECRET_KEY'] ?? ''}`,
	).toString('base64')}`,
	'Content-Type': 'application/json',
})

// Every request stays on the Mux host: a redirect is an error, never followed
// to another host with our credentials.
const REDIRECT = 'error' as const

const failure = (what: string, response: Response) =>
	new Error(`Mux ${what} failed: HTTP ${response.status}`)

/** The asset, or null when Mux has no such asset. */
export async function getMuxAsset(assetId: string): Promise<MuxAsset | null> {
	const response = await fetch(
		`${MUX_API}/assets/${encodeURIComponent(assetId)}`,
		{ headers: headers(), redirect: REDIRECT },
	)
	if (response.status === 404) return null
	if (!response.ok) throw failure('asset lookup', response)
	const asset = z
		.object({ data: MuxAssetSchema })
		.parse(await response.json()).data
	return { id: asset.id, status: asset.status, tracks: asset.tracks ?? [] }
}

/**
 * Adds an English subtitles track, named `name`, that Mux fetches from
 * `url`; returns its id.
 */
export async function addMuxCaptionsTrack(
	assetId: string,
	url: string,
	name: string,
): Promise<string> {
	const response = await fetch(
		`${MUX_API}/assets/${encodeURIComponent(assetId)}/tracks`,
		{
			method: 'POST',
			headers: headers(),
			redirect: REDIRECT,
			body: JSON.stringify({
				url,
				type: 'text',
				text_type: 'subtitles',
				closed_captions: true,
				language_code: CAPTIONS_LANGUAGE,
				name,
				passthrough: CAPTIONS_TRACK_NAME,
			}),
		},
	)
	if (!response.ok) throw failure('add captions track', response)
	return z.object({ data: z.object({ id: z.string() }) }).parse(
		await response.json(),
	).data.id
}

/** Renames a captions track to "English" (Mux's Update Asset Track). */
export async function renameMuxCaptionsTrack(
	assetId: string,
	trackId: string,
): Promise<void> {
	const response = await fetch(
		`${MUX_API}/assets/${encodeURIComponent(assetId)}/tracks/${encodeURIComponent(trackId)}`,
		{
			method: 'PATCH',
			headers: headers(),
			redirect: REDIRECT,
			body: JSON.stringify({
				name: CAPTIONS_TRACK_NAME,
				language_code: CAPTIONS_LANGUAGE,
			}),
		},
	)
	if (!response.ok) throw failure('rename captions track', response)
}

/** Deletes one track; a track that is already gone counts as deleted. */
export async function deleteMuxTrack(
	assetId: string,
	trackId: string,
): Promise<void> {
	const response = await fetch(
		`${MUX_API}/assets/${encodeURIComponent(assetId)}/tracks/${encodeURIComponent(trackId)}`,
		{ method: 'DELETE', headers: headers(), redirect: REDIRECT },
	)
	if (response.status === 404 || response.ok) return
	throw failure('delete track', response)
}
