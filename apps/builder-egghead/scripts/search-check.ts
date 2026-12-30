/**
 * Compares search with the database, and repairs what's wrong when told to.
 * A person runs it, after a data fix by SQL for example. Nothing runs it by itself.
 *
 *   pnpm search:check [--list <new file>] [--save <new file>]
 *   pnpm search:check --save <new file> --add <n> | --correct <n> | --remove <n>
 *   pnpm search:check --restore <file of an earlier --save>
 *
 * Without a flag it only reads, and prints counts. `n` is the count of the run before:
 * with any other number nothing is written. One action at a time.
 *
 * `--save` writes a copy of the whole index. With an action there's a second file, with
 * `.changes` at its end: every entry the action touches, before and after. `--restore`
 * takes the first name and puts those back. An entry that was saved in between stays.
 * The files hold whole entries, so they go into a folder only you can read. `--list`
 * writes what each action would do, for reading.
 *
 * Environment: DATABASE_URL (reads only), TYPESENSE_COLLECTION_NAME,
 * NEXT_PUBLIC_TYPESENSE_HOST and TYPESENSE_WRITE_API_KEY. The key must be allowed to
 * read and export too. TYPESENSE_URL instead of the host is for a local server.
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import Typesense from 'typesense'

import { pool } from './search-check/db'
import { type Action, plan, readChanges, SearchCheckError, write, writePrivate } from './search-check/run'

const ACTIONS = ['add', 'correct', 'remove'] as const satisfies Action[]

function readFlags<T>(read: () => T) {
	try {
		return read()
	} catch (error) {
		throw new SearchCheckError(error instanceof Error ? error.message : 'Unknown flag')
	}
}

function options() {
	const file = { type: 'string' } as const
	const names = { list: file, save: file, restore: file, add: file, correct: file, remove: file }
	const { values } = readFlags(() => parseArgs({ options: names }))
	const path = (name?: string) =>
		name === undefined ? undefined : resolve(process.env.INIT_CWD ?? '.', name)
	const [action, more] = ACTIONS.filter((name) => values[name] !== undefined)
	const wanted = action && values[action]
	if (more) throw new SearchCheckError('One action at a time')
	if (wanted !== undefined && !/^\d+$/.test(wanted))
		throw new SearchCheckError(`--${action} needs the number of the run before`)
	if (action && !values.save) throw new SearchCheckError(`--${action} needs --save <new file>`)
	if (values.restore && Object.keys(values).length > 1)
		throw new SearchCheckError('--restore stands alone')
	return {
		action,
		count: Number(wanted),
		list: path(values.list),
		save: path(values.save),
		restore: path(values.restore),
	}
}

function openCollection() {
	const need = (name: string) => {
		const value = process.env[name]
		if (!value) throw new SearchCheckError(`${name} is required`)
		return value
	}
	const url = new URL(process.env.TYPESENSE_URL ?? `https://${need('NEXT_PUBLIC_TYPESENSE_HOST')}`)
	const name = need('TYPESENSE_COLLECTION_NAME')
	console.log(`Search: ${name} at ${url.hostname}`)
	return new Typesense.Client({
		nodes: [
			{
				host: url.hostname,
				port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
				protocol: url.protocol.slice(0, -1),
			},
		],
		apiKey: need('TYPESENSE_WRITE_API_KEY'),
		connectionTimeoutSeconds: 60,
	}).collections(name)
}

const count = (name: string, n: number) => console.log(`${String(n).padStart(6)}  ${name}`)
const changesOf = (save: string) => `${save}.changes`

async function run() {
	const { action, count: wanted, list, save, restore } = options()
	const collection = openCollection()
	const show = (result: Awaited<ReturnType<typeof write>>) => {
		count('written', result.written)
		count('were like that already', result.already)
		count('saved by somebody since, left alone', result.savedSince)
	}

	if (restore) {
		const changes = readChanges(changesOf(restore))
		show(await write(collection, changes.map(({ id, before, after }) => ({ id, before: after, after: before }))))
		return
	}

	const { entries, rows, actions, report } = await plan(collection)
	count('entries in search', entries.length)
	count('pages in the database', rows)
	for (const name of ACTIONS) {
		console.log('')
		count(`to ${name}`, actions[name].length)
		if (name !== 'correct') continue
		const reasons = actions.correct.flatMap((change) => change.reasons)
		for (const [reason, same] of Map.groupBy(reasons, (reason) => reason))
			count(`  ${reason}`, same.length)
	}
	console.log('\nLeft alone:')
	for (const [reason, found] of Object.entries(report)) count(reason, found.length)

	if (list)
		writePrivate(list, [
			...ACTIONS.flatMap((name) =>
				actions[name].map((change) => ({ action: name, ...differences(change) })),
			),
			...Object.entries(report).flatMap(([reason, found]) =>
				found.map((one) => ({
					action: 'none',
					reason,
					id: one.id,
					type: one.type,
					slug: one.slug,
				})),
			),
		])
	if (action && actions[action].length !== wanted)
		throw new SearchCheckError(
			`--${action} ${wanted}, but it's ${actions[action].length} now. Nothing is written.`,
		)
	if (save) writePrivate(save, entries)
	if (!save || !action) return
	const changes = actions[action].map(({ id, before, after }) => ({ id, before, after }))
	writePrivate(changesOf(save), changes)
	console.log('')
	show(await write(collection, changes))
}

/** For reading: only the fields that change, and long texts cut. */
function differences({ before, after, ...rest }: Awaited<ReturnType<typeof plan>>['actions']['add'][number]) {
	const short = (value: unknown) =>
		typeof value === 'string' && value.length > 160 ? `${value.slice(0, 160)}…` : value
	const entry = after ?? before
	const names = Object.keys({ ...before, ...after }).filter(
		(name) => JSON.stringify(before?.[name]) !== JSON.stringify(after?.[name]),
	)
	const only = (from: typeof before) =>
		from && Object.fromEntries(names.map((name) => [name, short(from[name])]))
	return { ...rest, slug: entry?.slug, before: only(before), after: only(after) }
}

function codeOf(error: unknown) {
	if (!(error instanceof Error)) return 'unknown error'
	const code = 'code' in error ? error.code : 'httpStatus' in error ? error.httpStatus : ''
	return `${error.name} ${code}`.trim()
}

try {
	await run()
} catch (error) {
	// A driver's error can hold a query, an address or a key. Its code says enough.
	console.error(error instanceof SearchCheckError ? error.message : `No data: ${codeOf(error)}`)
	process.exitCode = 1
} finally {
	pool.end(() => {})
}
