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
	'reads all tag types except hidden tags before cutover',
	'keeps the Rails-only topic',
	'offers only local tags while writes are paused even when Rails',
	'keeps the provider byline',
	'preserves the live registry',
	'identity rules',
	'instructor-invite-completed under Inngest replay',
	'the users table name used by the fake database',
]

// Without them the nine MySQL cases are skipped. That's fine at your desk, not in CI.
if (process.env.CI && !(process.env.STAFF_MYSQL_TEST_URL && process.env.INVITE_MYSQL_TEST_URL))
	throw new Error('Set STAFF_MYSQL_TEST_URL and INVITE_MYSQL_TEST_URL, or nine cases are skipped')

export default defineConfig({
	...workshops,
	test: {
		...workshops.test,
		maxWorkers: 4,
		minWorkers: 1,
		// Each file by its name: scripts/merge-ready-paths.ts reads this list.
		include: [
			'test/switchb/machine-routes.test.ts',
			'test/switchb/outage-rehearsal.test.ts',
			'test/switchb/whole-way.test.ts',
			'test/auth/staff-sign-in.test.ts',
			'test/auth/staff-sign-in.mysql.test.ts',
			'test/content/builder-job-registry.test.ts',
			'test/content/builder-profiles-tags.test.ts',
			'test/content/builder-create-index.test.ts',
			'test/content/builder-publication.test.ts',
			'test/content/invite-rails-identity.test.ts',
			'test/content/invite-identity.mysql.test.ts',
		],
		setupFiles: ['./test/switchb/setup.ts'],
		testNamePattern: new RegExp('^(?!.*(?:' + legacy.join('|') + '))'),
		env: { SWITCHB_REHEARSAL: '1' },
	},
})
