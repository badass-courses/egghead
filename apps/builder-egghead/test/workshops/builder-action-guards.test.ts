import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path/posix'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Next can dispatch any export of a 'use server' file by id, whatever the URL
 * path, so each one must check its own caller before it touches data
 * (sec-20261121-008). Reads with no check of their own belong in a
 * 'server-only' file, whose callers do the checking.
 *
 * This looks for a call to a guard ahead of the first data call. It can't tell
 * whether the code acts on the answer. Actions written inside a component are
 * not covered.
 */

/** Callable without an editor session, and why that is safe. */
const PUBLIC_ACTIONS: Record<string, string> = {
	'app/(content)/posts/[slug]/edit/actions.ts#onPostPublish':
		'Only writes a fixed line to the log.',
	'app/(content)/prompts/[slug]/edit/actions.ts#onPromptSave':
		'Only redirects, to the prompt the caller names.',
	'app/(user)/login/actions.ts#getCsrf':
		"The sign-in pages run it before anyone is signed in. It returns the caller's own token.",
}

const GUARD =
	/\b(requireCanManageResource|requireContentEditor|requireAdmin|requireManagedStructure(Moves|Rows)|getServerAuthSession)\(/
const DATA = /\b(db|trx|courseBuilderAdapter)\.|eggheadPgQuery\(|inngest\.send\(|fetch\(|revalidate(Path|Tag)\(/

/** An export: its name outside, its name inside, and the module it comes from. */
type Exported = { name: string; local?: string; from?: string }
type Sources = Map<string, string>

const printer = ts.createPrinter({ removeComments: true })
const specifier = (node?: ts.Expression) =>
	node && ts.isStringLiteral(node) ? node.text : undefined

function reader(sources: Sources) {
	const parsed = new Map<string, ts.SourceFile>()
	const parse = (file: string) => {
		const known = parsed.get(file)
		if (known) return known
		const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
		const source = ts.createSourceFile(file, sources.get(file) ?? '', ts.ScriptTarget.Latest, true, kind)
		parsed.set(file, source)
		return source
	}

	const target = (from: string, spec: string) => {
		const base = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? join(dirname(from), spec) : null
		if (base === null) return undefined
		return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((path) => sources.has(path))
	}

	const isAction = (file: string) => {
		const [first] = parse(file).statements
		return Boolean(first && ts.isExpressionStatement(first) && specifier(first.expression) === 'use server')
	}

	/** Every runtime export. One with no `local` name can't be followed. */
	const exportsOf = (file: string): Exported[] =>
		parse(file).statements.flatMap((node): Exported[] => {
			if (ts.isExportAssignment(node)) return [{ name: 'default' }]
			if (ts.isExportDeclaration(node)) {
				if (node.isTypeOnly) return []
				if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return [{ name: '*' }]
				return node.exportClause.elements
					.filter((item) => !item.isTypeOnly)
					.map((item) => ({
						name: item.name.text,
						local: (item.propertyName ?? item.name).text,
						from: specifier(node.moduleSpecifier),
					}))
			}
			const words = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []
			if (!words.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) return []
			if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return []
			if (words.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) return [{ name: 'default' }]
			if (ts.isFunctionDeclaration(node) && node.name)
				return [{ name: node.name.text, local: node.name.text }]
			if (ts.isVariableStatement(node))
				return node.declarationList.declarations.map(({ name }) =>
					ts.isIdentifier(name) ? { name: name.text, local: name.text } : { name: name.getText() },
				)
			return [{ name: node.getText().slice(0, 40) }]
		})

	const exported = (file: string | undefined, name: string): string | null => {
		if (!file) return null
		const found = exportsOf(file).find((item) => item.name === name)
		if (!found?.local) return null
		return found.from ? exported(target(file, found.from), found.local) : declared(file, found.local)
	}

	/** One function's own code, without comments, followed through imports. */
	const declared = (file: string, name: string): string | null => {
		const source = parse(file)
		const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, source)
		for (const node of source.statements) {
			if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body) return print(node.body)
			if (ts.isVariableStatement(node))
				for (const { name: bound, initializer } of node.declarationList.declarations)
					if (bound.getText() === name)
						return initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
							? print(initializer.body)
							: null
			const named = ts.isImportDeclaration(node) && node.importClause?.namedBindings
			if (ts.isImportDeclaration(node) && named && ts.isNamedImports(named))
				for (const item of named.elements)
					if (item.name.text === name)
						return exported(
							target(file, specifier(node.moduleSpecifier) ?? ''),
							(item.propertyName ?? item.name).text,
						)
		}
		return null
	}

	return { isAction, exportsOf, exported }
}

/** Every export of a 'use server' file, with what this test makes of it. */
function judge(sources: Sources) {
	const { isAction, exportsOf, exported } = reader(sources)
	return new Map(
		[...sources.keys()].filter(isAction).flatMap((file) =>
			exportsOf(file).map(({ name }): [string, 'checked' | 'unchecked' | 'cannot tell'] => {
				const code = exported(file, name)
				if (code === null) return [`${file}#${name}`, 'cannot tell']
				const guard = code.search(GUARD)
				const data = code.search(DATA)
				return [`${file}#${name}`, guard === -1 || (data !== -1 && data < guard) ? 'unchecked' : 'checked']
			}),
		),
	)
}

const root = fileURLToPath(new URL('../../src/', import.meta.url))
const sources: Sources = new Map()
const walk = (dir: string) => {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name)
		if (statSync(path).isDirectory()) walk(path)
		else if (/\.(ts|tsx)$/.test(name)) sources.set(relative(root, path), readFileSync(path, 'utf8'))
	}
}
walk(root)

describe("every export of a 'use server' file", () => {
	const actions = judge(sources)

	it('is found, through re-exports too (inventory sanity)', () => {
		expect([...actions.keys()]).toEqual(
			expect.arrayContaining([
				'lib/events-query.ts#updateEvent',
				'lib/posts-query.ts#removePostFromCoursePost',
				'lib/posts-query.ts#searchLessons',
				'lib/posts/write.ts#addTagToPost',
				'lib/video-resource-query.ts#getVideoResource',
			]),
		)
	})

	it('calls a guard before its first data call, unless listed as public', () => {
		const failing = [...actions].filter(([key, result]) => result !== 'checked' && !(key in PUBLIC_ACTIONS))
		expect(failing).toEqual([])
	})

	it('is still there if it is listed as public', () => {
		expect(Object.keys(PUBLIC_ACTIONS).filter((key) => !actions.has(key))).toEqual([])
	})
})

describe('the guard check itself', () => {
	const resultOf = (code: string, others: Record<string, string> = {}) =>
		Object.fromEntries(judge(new Map(Object.entries({ 'a.ts': `// A note.\n'use server'\n${code}`, ...others }))))

	it.each([
		['a guard first', `export async function go() { await requireAdmin(); await db.query.x() }`, 'checked'],
		['no guard', `export const go = async () => db.query.x()`, 'unchecked'],
		['data before the guard', `export async function go() { await db.query.x(); await requireAdmin() }`, 'unchecked'],
		['a guard only in a comment', `export async function go() { /* requireAdmin() */ await db.query.x() }`, 'unchecked'],
		[
			'a guard only in the next function',
			`export async function go() { return db.query.x() }\nasync function next() { await requireAdmin() }`,
			'unchecked',
		],
		['a value it cannot read', `export const go = wrap(async () => {})`, 'cannot tell'],
	])('%s', (_, code, result) => {
		expect(resultOf(code)).toEqual({ 'a.ts#go': result })
	})

	it.each([
		[`export { go } from './b'`, 'a.ts#go'],
		[`import { go as run } from './b'\nexport { run }`, 'a.ts#run'],
		[`async function local() { return db.query.x() }\nexport { local as go }`, 'a.ts#go'],
	])('follows %s to the real function', (code, key) => {
		const read = { 'b.ts': `import 'server-only'\nexport async function go() { return db.query.x() }` }
		expect(resultOf(code, read)).toEqual({ [key]: 'unchecked' })
		const guarded = { 'b.ts': `export async function go() { await requireAdmin(); return db.query.x() }` }
		if (!code.includes('local')) expect(resultOf(code, guarded)).toEqual({ [key]: 'checked' })
	})

	it.each([
		`export default async function go() { await requireAdmin() }`,
		`export * from './b'`,
		`export { go } from 'a-package'`,
	])('refuses to judge %s', (code) => {
		expect(Object.values(resultOf(code, { 'b.ts': '' }))).toEqual(['cannot tell'])
	})
})
