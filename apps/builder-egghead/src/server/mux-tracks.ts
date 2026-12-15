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
})
export type MuxTrack = z.infer<typeof MuxTrackSchema>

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

/** Adds an English subtitles track Mux fetches from `url`; returns its id. */
export async function addMuxCaptionsTrack(
	assetId: string,
	url: string,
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
				language_code: 'en-US',
				name: 'English',
				passthrough: 'English',
			}),
		},
	)
	if (!response.ok) throw failure('add captions track', response)
	return z.object({ data: z.object({ id: z.string() }) }).parse(
		await response.json(),
	).data.id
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
