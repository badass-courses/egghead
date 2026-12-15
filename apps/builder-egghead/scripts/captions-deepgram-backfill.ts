/**
 * Captions backfill: re-transcribe published videos with no captions in Mux.
 * The rules live in src/lib/captions/deepgram-backfill.ts; this file wires the
 * real CourseBuilder read, Mux read and Deepgram order.
 *
 * Owner-run. A dry run by default: it reads, counts and orders nothing.
 *
 *   node --import tsx scripts/captions-deepgram-backfill.ts \
 *     --queue <captionless-published-rails-srt.json> \
 *     --parented <captionless-parented.json> \
 *     [--apply [--limit N]] [--out <new ids-only report file>]
 *
 * Environment:
 * - always: DATABASE_URL and NEXT_PUBLIC_APP_NAME (read in a READ ONLY
 *   session; this script never writes CourseBuilder, Deepgram's callback
 *   does), and MUX_ACCESS_TOKEN_ID and MUX_SECRET_KEY (asset reads only);
 * - with --apply: DEEPGRAM_API_KEY, plus COURSEBUILDER_URL and
 *   NEXTAUTH_SECRET, which must be production's, so the builder accepts the
 *   signed callbacks.
 */
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import mysql, { type RowDataPacket } from 'mysql2/promise'

import { deepgramTranscriptProvider } from '../src/coursebuilder/deepgram-transcript-provider'
import { mysqlConnectionOptionsFromUrl } from '../src/db/smoke-probe'
import {
	applyConfigFromEnv,
	type CbVideo,
	exitCodeFor,
	type MuxMedia,
	muxMediaFor,
	orderWith,
	runBackfill,
	summarize,
	type Target,
} from '../src/lib/captions/deepgram-backfill'

const TABLE_PREFIX = /^[A-Za-z0-9_-]+$/
const BATCH = 200

function requireEnv(name: string) {
	const value = process.env[name]
	if (!value) throw new Error(`${name} is required`)
	return value
}

const chunks = <T>(items: readonly T[]) =>
	Array.from({ length: Math.ceil(items.length / BATCH) }, (_, i) =>
		items.slice(i * BATCH, (i + 1) * BATCH),
	)

async function readCb(targets: readonly Target[]): Promise<Map<string, CbVideo>> {
	const prefix = requireEnv('NEXT_PUBLIC_APP_NAME')
	if (!TABLE_PREFIX.test(prefix)) throw new Error('Invalid table prefix')
	const resources = `\`${prefix}_ContentResource\``
	const links = `\`${prefix}_ContentResourceResource\``
	const connection = await mysql.createConnection(
		mysqlConnectionOptionsFromUrl(requireEnv('DATABASE_URL')),
	)
	try {
		// Read only: refuse to go on if the session can't be made read-only.
		await connection.query('SET SESSION TRANSACTION READ ONLY')
		const videos = new Map<string, RowDataPacket>()
		const parents = new Map<string, boolean>()
		const linked = new Set<string>()
		for (const batch of chunks(targets)) {
			const videoIds = batch.map((t) => t.videoResource)
			const parentIds = batch.map((t) => t.parent)
			const [videoRows] = await connection.query<RowDataPacket[]>(
				`SELECT id,
				   (type = 'videoResource' AND deletedAt IS NULL) AS live,
				   (JSON_TYPE(JSON_EXTRACT(fields, '$.srt')) = 'STRING'
				     AND CHAR_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(fields, '$.srt'))) > 0) AS hasSrt,
				   IF(JSON_TYPE(JSON_EXTRACT(fields, '$.muxAssetId')) = 'STRING',
				     JSON_UNQUOTE(JSON_EXTRACT(fields, '$.muxAssetId')), NULL) AS muxAssetId
				 FROM ${resources} WHERE id IN (?)`,
				[videoIds],
			)
			for (const row of videoRows) videos.set(String(row['id']), row)
			const [parentRows] = await connection.query<RowDataPacket[]>(
				`SELECT id,
				   (JSON_TYPE(JSON_EXTRACT(fields, '$.description')) = 'STRING'
				     AND CHAR_LENGTH(TRIM(JSON_UNQUOTE(JSON_EXTRACT(fields, '$.description')))) > 0) AS hasDescription
				 FROM ${resources} WHERE id IN (?)`,
				[parentIds],
			)
			for (const row of parentRows) {
				parents.set(String(row['id']), Number(row['hasDescription']) === 1)
			}
			const [linkRows] = await connection.query<RowDataPacket[]>(
				`SELECT resourceOfId, resourceId FROM ${links}
				 WHERE resourceId IN (?) AND deletedAt IS NULL`,
				[videoIds],
			)
			for (const row of linkRows) {
				linked.add(`${String(row['resourceOfId'])}>${String(row['resourceId'])}`)
			}
		}
		return new Map(
			targets.flatMap((t) => {
				const video = videos.get(t.videoResource)
				if (!video) return []
				const muxAssetId = video['muxAssetId']
				const state: CbVideo = {
					live: Number(video['live']) === 1,
					linked: linked.has(`${t.parent}>${t.videoResource}`),
					hasSrt: Number(video['hasSrt']) === 1,
					muxAssetId: typeof muxAssetId === 'string' && muxAssetId ? muxAssetId : null,
					parentHasDescription: parents.get(t.parent) ?? false,
				}
				return [[t.videoResource, state] as const]
			}),
		)
	} finally {
		await connection.end()
	}
}

/** One video's caption state right now, on its own read-only session. */
async function recheck(videoResourceId: string): Promise<'ok' | 'has-srt' | 'gone'> {
	const prefix = requireEnv('NEXT_PUBLIC_APP_NAME')
	if (!TABLE_PREFIX.test(prefix)) throw new Error('Invalid table prefix')
	const connection = await mysql.createConnection(
		mysqlConnectionOptionsFromUrl(requireEnv('DATABASE_URL')),
	)
	try {
		await connection.query('SET SESSION TRANSACTION READ ONLY')
		const [rows] = await connection.query<RowDataPacket[]>(
			`SELECT (type = 'videoResource' AND deletedAt IS NULL) AS live,
			   (JSON_TYPE(JSON_EXTRACT(fields, '$.srt')) = 'STRING'
			     AND CHAR_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(fields, '$.srt'))) > 0) AS hasSrt
			 FROM \`${prefix}_ContentResource\` WHERE id = ?`,
			[videoResourceId],
		)
		const [row] = rows
		if (!row || Number(row['live']) !== 1) return 'gone'
		return Number(row['hasSrt']) === 1 ? 'has-srt' : 'ok'
	} finally {
		await connection.end()
	}
}

async function readMuxMedia(muxAssetId: string): Promise<MuxMedia> {
	const auth = Buffer.from(
		`${requireEnv('MUX_ACCESS_TOKEN_ID')}:${requireEnv('MUX_SECRET_KEY')}`,
	).toString('base64')
	const response = await fetch(
		`https://api.mux.com/video/v1/assets/${encodeURIComponent(muxAssetId)}`,
		{ headers: { Authorization: `Basic ${auth}` } },
	)
	if (response.status === 404) return { kind: 'no-asset' }
	if (!response.ok) throw new Error(`Mux asset read failed: HTTP ${response.status}`)
	const body: unknown = await response.json()
	const data =
		typeof body === 'object' && body !== null ? Reflect.get(body, 'data') : undefined
	return muxMediaFor(data)
}

async function main() {
	const { values } = parseArgs({
		options: {
			queue: { type: 'string' },
			parented: { type: 'string' },
			apply: { type: 'boolean', default: false },
			limit: { type: 'string' },
			out: { type: 'string' },
		},
		strict: true,
	})
	if (!values.queue || !values.parented) {
		throw new Error('--queue and --parented are required')
	}
	const limit = values.limit === undefined ? undefined : Number(values.limit)
	if (values.limit !== undefined && !values.apply) {
		throw new Error('--limit only applies with --apply')
	}
	// Check every credential before the first read, so --apply never stops
	// half-configured.
	for (const name of ['DATABASE_URL', 'NEXT_PUBLIC_APP_NAME', 'MUX_ACCESS_TOKEN_ID', 'MUX_SECRET_KEY']) {
		requireEnv(name)
	}
	const applyConfig = values.apply ? applyConfigFromEnv(process.env) : null
	const order = applyConfig
		? orderWith(
				deepgramTranscriptProvider({
					apiKey: applyConfig.apiKey,
					coursebuilderUrl: applyConfig.coursebuilderUrl,
					getCallbackSecret: () => applyConfig.callbackSecret,
				}),
			)
		: async () => {
				throw new Error('dry run: no orders')
			}

	// Ids and reasons only, never overwritten, readable by the owner alone.
	// Opened before anything is read or ordered, so an existing path fails
	// before Deepgram is called, not after.
	const out = values.out ? openSync(values.out, 'wx', 0o600) : null
	try {
		const report = await runBackfill(
			JSON.parse(readFileSync(values.queue, 'utf8')),
			JSON.parse(readFileSync(values.parented, 'utf8')),
			{ readCb, readMuxMedia, recheck, orderTranscript: order },
			{ apply: values.apply, ...(limit === undefined ? {} : { limit }) },
		)
		if (out !== null) {
			writeFileSync(out, `${JSON.stringify(report.lists, null, 2)}\n`)
		}
		console.log(JSON.stringify(summarize(report), null, 2))
		process.exitCode = exitCodeFor(report)
	} finally {
		if (out !== null) closeSync(out)
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error))
	process.exitCode = 1
})
