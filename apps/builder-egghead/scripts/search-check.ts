/**
 * Compares search with the database, and repairs what's wrong when told to.
 * A person runs it, after a data fix by SQL for example. Nothing runs it by itself.
 *
 *   pnpm search:check [--list <new file>] [--save <new file>]
 *   pnpm search:check --save <new file> --add <n:hash> | --correct … | --remove …
 *   pnpm search:check --restore <file of an earlier --save>
 *
 * Without a flag it only reads, and prints counts. `n:hash` is what the run before said:
 * if by now it would do anything else, nothing is written. One action at a time.
 *
 * `--save` writes a copy of the whole index. With an action there's a second file, with
 * `.changes` at its end: every entry the action touches, before and after. `--restore`
 * takes the first name and puts those back. An entry that was saved in between stays, and
 * nothing comes back whose page has changed or has another entry by now. What went as
 * "not wanted" comes back without a look at its page. What was added goes in any case.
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
import {
	type Action,
	markOf,
	plan,
	readChanges,
	reasonOf,
	SearchCheckError,
	write,
	writePrivate,
} from './search-check/run'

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
	const { values } = readFlags(() =>
		parseArgs({
			options: { list: file, save: file, restore: file, add: file, correct: file, remove: file },
		}),
	)
	const path = (name?: string) =>
		name === undefined ? undefined : resolve(process.env.INIT_CWD ?? '.', name)
	const [action, more] = ACTIONS.filter((name) => values[name] !== undefined)
	const wanted = action && values[action]
	if (more) throw new SearchCheckError('One action at a time')
	if (wanted !== undefined && !/^\d+:[0-9a-f]{8}$/.test(wanted))
		throw new SearchCheckError(`--${action} needs what the run before said, like 12:0a1b2c3d`)
	if (action && !values.save) throw new SearchCheckError(`--${action} needs --save <new file>`)
	if (values.restore && Object.keys(values).length > 1)
		throw new SearchCheckError('--restore stands alone')
	return {
		action,
		wanted,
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
	const { action, wanted, list, save, restore } = options()
	const collection = openCollection()
	const show = (result: Awaited<ReturnType<typeof write>>) => {
		count('written', result.written)
		count('were like that already', result.already)
		count('saved by somebody since, left alone', result.savedSince)
		count('page changed since, left alone', result.pageChanged)
	}

	if (restore) {
		const changes = readChanges(changesOf(restore))
		show(
			await write(
				collection,
				changes.map(({ id, before, after, row }) => ({
					id,
					before: after,
					after: before,
					// What was added goes again, whatever happened to its page.
					row: before ? row : undefined,
				})),
				'Run the same --restore again.',
			),
		)
		return
	}

	const { entries, rows, actions, report } = await plan(collection)
	count('entries in search', entries.length)
	count('pages in the database', rows)
	for (const name of ACTIONS) {
		console.log('')
		count(`to ${name}`, actions[name].length)
		const reasons = actions[name].flatMap((change) => change.reasons)
		if (name !== 'add')
			for (const [reason, same] of Map.groupBy(reasons, (reason) => reason))
				count(`  ${reason}`, same.length)
		if (actions[name].length) console.log(`        with --${name} ${markOf(actions[name])}`)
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
	if (action && markOf(actions[action]) !== wanted)
		throw new SearchCheckError(
			`--${action} ${wanted}, but it's ${markOf(actions[action])} now. Nothing is written.`,
		)
	if (save) writePrivate(save, entries)
	if (!save || !action) return
	writePrivate(
		changesOf(save),
		actions[action].map(({ id, before, after, row }) => ({ id, before, after, row })),
	)
	console.log('')
	show(await write(collection, actions[action], `To take them back: --restore ${save}`))
}

/** For reading: only the fields that change, and long texts cut. */
function differences({ id, reasons, row, before, after }: Awaited<ReturnType<typeof plan>>['actions']['add'][number]) {
	const short = (value: unknown) =>
		typeof value === 'string' && value.length > 160 ? `${value.slice(0, 160)}…` : value
	const entry = after ?? before
	const names = Object.keys({ ...before, ...after }).filter(
		(name) => JSON.stringify(before?.[name]) !== JSON.stringify(after?.[name]),
	)
	const only = (from: typeof before) =>
		from && Object.fromEntries(names.map((name) => [name, short(from[name])]))
	return {
		id,
		row: row?.id,
		reasons,
		slug: entry?.slug,
		before: only(before),
		after: only(after),
	}
}

try {
	await run()
} catch (error) {
	console.error(reasonOf(error))
	process.exitCode = 1
} finally {
	pool.end(() => {})
}
