import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { afterAll, beforeEach, expect, vi } from 'vitest'
import { pauses, switches } from './modes'

// Counters survive caught exceptions, retries, resetModules and resetAllMocks.
// Install before importing Builder, including its module-level pool constructor.
const guard = vi.hoisted(() => {
	for (const key of [
		'EGGHEAD_CLIENT_ID',
		'EGGHEAD_CLIENT_SECRET',
		'EGGHEAD_ADMIN_TOKEN',
		'EGGHEAD_SUPPORT_BOT_TOKEN',
		'EGGHEAD_API_V1_BASE_URL',
		'EGGHEAD_POSTGRES_DATABASE_URL',
		'DATABASE_URL',
	])
		delete process.env[key]
	const attempts = { http: 0, redirect: 0, pg: 0, socket: 0 }
	function deny(kind: keyof typeof attempts): never {
		attempts[kind]++
		throw new Error('Switch B denied ' + kind)
	}
	return { attempts, deny }
})
vi.mock('pg', () => {
	class Pool {
		constructor() {
			guard.deny('pg')
		}
	}
	return { Pool, Client: Pool, default: { Pool, Client: Pool } }
})
vi.mock('@/db/eggheadPostgres', () => ({
	eggheadPgQuery: async () => guard.deny('pg'),
	getEggheadPostgresClient: async () => guard.deny('pg'),
}))

for (const key of switches) process.env[key] = 'true'
for (const key of pauses) delete process.env[key]
process.env.BUILDER_TYPESENSE_STAGED_COLLECTION = 'staged_test'

const allowed = [process.env.STAFF_MYSQL_TEST_URL, process.env.INVITE_MYSQL_TEST_URL].flatMap(
	(value) => (value ? [new URL(value)] : []),
)
const originalConnect = Socket.prototype.connect
Socket.prototype.connect = new Proxy(originalConnect, {
	apply(target, socket, args) {
		const options = Array.isArray(args[0]) ? args[0][0] : args[0]
		if (
			!allowed.some(
				(url) =>
					['127.0.0.1', 'localhost'].includes(url.hostname) &&
					options?.host === url.hostname &&
					Number(options.port) === Number(url.port || 3306),
			)
		)
			guard.deny('socket')
		return Reflect.apply(target, socket, args)
	},
})
const originalFetch = globalThis.fetch
const deniedFetch = async () => guard.deny('http')
globalThis.fetch = deniedFetch
const OriginalResponse = globalThis.Response
function inspectLocation(location: string | null) {
	if (!location) return
	const url = new URL(location, 'https://builder.example.test')
	if (
		!['builder.example.test', 'builder.egghead.io'].includes(url.hostname) ||
		/^\/(oauth\/authorize|api\/auth\/signin\/egghead)(\/|$)/.test(url.pathname)
	)
		guard.deny('redirect')
}
globalThis.Response = class extends OriginalResponse {
	constructor(body?: BodyInit | null, init?: ResponseInit) {
		super(body, init)
		inspectLocation(this.headers.get('location'))
	}
	static override redirect(url: string | URL, status?: number) {
		inspectLocation(String(url))
		return OriginalResponse.redirect(url, status)
	}
}
const originalAppend = Headers.prototype.append
Headers.prototype.append = function (name, value) {
	if (name.toLowerCase() === 'location') inspectLocation(value)
	originalAppend.call(this, name, value)
}
const originalSet = Headers.prototype.set
Headers.prototype.set = function (name, value) {
	if (name.toLowerCase() === 'location') inspectLocation(value)
	originalSet.call(this, name, value)
}

// Controls run in each isolated worker before the first application import.
const pg = await import('pg')
const legacy = await import('@/db/eggheadPostgres')
await assert.rejects(fetch('https://app.egghead.io/api/v1/tags'), /denied http/)
const { NextResponse } = await import('next/server')
assert.throws(
	() => NextResponse.redirect('https://app.egghead.io/oauth/authorize'),
	/denied redirect/,
)
await assert.rejects(legacy.eggheadPgQuery('SELECT 1'), /denied pg/)
await assert.rejects(legacy.getEggheadPostgresClient(), /denied pg/)
assert.throws(() => new pg.Pool(), /denied pg/)
assert.throws(() => new Socket().connect(5432), /denied socket/)
assert.deepEqual(guard.attempts, { http: 1, redirect: 1, pg: 3, socket: 1 })
const zero = { http: 0, redirect: 0, pg: 0, socket: 0 }
Object.assign(guard.attempts, zero)

afterAll(() => {
	globalThis.fetch = originalFetch
	globalThis.Response = OriginalResponse
	Socket.prototype.connect = originalConnect
	Headers.prototype.set = originalSet
	Headers.prototype.append = originalAppend
	expect(guard.attempts).toEqual(zero)
})

const { enablePayments, signedCheckout } = await import('./payments')
enablePayments()

// Start a real signed checkout alongside each case and join it even if the
// case fails. Rollback cases drive their own full traffic matrix instead.
beforeEach(({ task, onTestFinished }) => {
	if (task.name.startsWith('rollback:')) return
	const checkout = Promise.allSettled([signedCheckout()])
	onTestFinished(async () => {
		const [result] = await checkout
		if (result.status === 'rejected') throw result.reason
		expect(guard.attempts).toEqual(zero)
	})
})
