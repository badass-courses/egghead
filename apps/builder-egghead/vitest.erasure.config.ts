import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
	resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
	test: {
		include: [
			'test/auth/egghead-sign-in.test.ts',
			'test/auth/erasure-mail.test.ts',
			'test/auth/erasure-adapter.test.ts',
			'test/auth/erasure-send-step.test.ts',
			'test/auth/erasure-registry.test.ts',
		],
	},
})
