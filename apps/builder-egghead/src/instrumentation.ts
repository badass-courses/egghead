import { alarmMissingSuppressionKey } from '@egghead/core/erasure-suppression'
import { getBuilderRuntime } from './db/runtime-guard'

export function register() {
	const runtime = getBuilderRuntime()
	const deployed =
		process.env['VERCEL'] === '1' || process.env['VERCEL_ENV'] !== undefined
	alarmMissingSuppressionKey({
		runtime: deployed && runtime === 'local' ? 'beta' : runtime,
		key: process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'],
	})
}
