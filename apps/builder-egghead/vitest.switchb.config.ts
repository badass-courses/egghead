import { defineConfig } from 'vitest/config'
import workshops from './vitest.workshops.config'

// Missing storage would silently skip the sign-in and publishing rehearsal.
if (process.env.CI && !process.env.STAFF_MYSQL_TEST_URL)
	throw new Error('Set STAFF_MYSQL_TEST_URL for the builder rehearsal')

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
			'test/content/builder-create-index.test.ts',
			'test/content/builder-publication.test.ts',
		],
		setupFiles: ['./test/switchb/setup.ts'],
		env: { SWITCHB_REHEARSAL: '1' },
	},
})
