import { defineConfig } from 'vitest/config'
import workshops from './vitest.workshops.config'

// Reuse the product suites and their storage doubles. Legacy comparison cases
// deliberately call Rails, so only run those in the ordinary Builder gate.
const legacy = [
	'renders OAuth',
	'keeps the legacy profile gate',
	'logs a staged index failure without failing the committed legacy',
	'tells egghead.io, in the old mode',
	'tells egghead.io about a save although Rails failed',
	'tells egghead.io nothing when Rails refuses',
	'reads all tag types without a filter before cutover',
	'keeps the Rails-only topic',
	'offers only local tags while writes are paused even when Rails',
	'keeps the provider byline',
	'preserves the live registry',
	'identity rules',
	'instructor-invite-completed under Inngest replay',
	'the users table name used by the fake database',
]

export default defineConfig({
	...workshops,
	test: {
		...workshops.test,
		maxWorkers: 4,
		minWorkers: 1,
		include: [
			'test/switchb/*.test.ts',
			'test/auth/staff-sign-in{,.mysql}.test.ts',
			'test/content/builder-{job-registry,profiles-tags,create-index,publication}.test.ts',
			'test/content/invite-{rails-identity,identity.mysql}.test.ts',
		],
		setupFiles: ['./test/switchb/setup.ts'],
		testNamePattern: new RegExp('^(?!.*(?:' + legacy.join('|') + '))'),
		env: { SWITCHB_REHEARSAL: '1' },
	},
})
