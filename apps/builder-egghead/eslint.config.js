import baseConfig from '@coursebuilder/eslint-config/base.js'
import nextConfig from '@coursebuilder/eslint-config/nextjs.js'
import reactConfig from '@coursebuilder/eslint-config/react.js'

/** @type {import("eslint").Linter.Config[]} */
export default [
	...baseConfig,
	...reactConfig,
	...nextConfig,
	{
		// App-specific overrides
		rules: {},
	},
	{
		// Auth tests already have a typed project; the app project excludes test/.
		// Select that project rather than dropping typed ESLint rules.
		files: ['test/auth/**/*.ts'],
		languageOptions: {
			parserOptions: {
				project: './tsconfig.workshops.json',
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
]
