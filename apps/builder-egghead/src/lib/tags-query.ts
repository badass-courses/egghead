import 'server-only'

import { createHash } from 'node:crypto'
import { revalidateTag, unstable_cache } from 'next/cache'
import { db } from '@/db'
import { tag as tagTable } from '@/db/schema'
import { eq, isNull } from 'drizzle-orm'
import { z } from 'zod'

import {
	type EditorTag,
	EditorTagSchema,
	EggheadApiTagSchema,
	EggheadDbTagSchema,
	EggheadTag,
	EggheadTagSchema,
	Tag,
} from './tags'

const editorTags = z.array(EditorTagSchema)
const topics = z.array(EggheadTagSchema)

function tagWritesPaused() {
	return process.env.EGGHEAD_BUILDER_TAG_WRITES_PAUSED === 'true'
}

// Only issue this value against the final frozen Rails export. Keep its order:
// the API does not promise that popularity_order or DB row order matches it.
function topicDigest(tags: Tag[]) {
	const fields = tags.map(({ id, type, createdAt, updatedAt, fields: f }) => [
		id,
		type,
		createdAt.toISOString(),
		updatedAt.toISOString(),
		f.name,
		f.slug,
		f.label,
		f.description,
		f.image_url,
		f.contexts,
		f.url ?? null,
		f.popularity_order ?? null,
	])
	return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function frozenTopics(ids: string[], local: Tag[]) {
	const byId = new Map(local.map((tag) => [tag.id, tag]))
	const ordered = ids.map((id) => {
		const tag = byId.get(id)
		if (!tag) throw new Error('Frozen topic missing in CourseBuilder')
		byId.delete(id)
		return tag
	})
	// Rails imports use tag_<numeric id>. Only createTag's timestamp and random
	// suffix identify a native Builder topic outside the frozen export.
	const additional = [...byId.values()]
	if (additional.some(({ id }) => !/^tag_\d+_[a-z0-9]+$/.test(id))) {
		throw new Error('Unexpected topic outside frozen Rails export')
	}
	return { ordered, additional }
}

/** Set EGGHEAD_BUILDER_TAG_PARITY to the result only after the classic editor freezes. */
export function verifyFrozenTagParity(rails: Tag[], local: Tag[]) {
	const frozen = topics.min(1).parse(rails)
	const ids = frozen.map((tag) => tag.id)
	const { ordered } = frozenTopics(ids, topics.parse(local))
	const digest = topicDigest(frozen)
	if (topicDigest(ordered) !== digest) throw new Error('Frozen topic fields differ')
	return JSON.stringify({ ids, digest })
}

export function localTagParity() {
	return process.env.EGGHEAD_BUILDER_LOCAL_TAGS === 'true' &&
		process.env.EGGHEAD_BUILDER_CLASSIC_EDITOR_FROZEN === 'true'
		? process.env.EGGHEAD_BUILDER_TAG_PARITY
		: undefined
}

async function readTopics() {
	return topics.parse(await db.query.tag.findMany({ where: eq(tagTable.type, 'topic') }))
}

async function readVerifiedTopics(parity: string) {
	const { ids, digest } = z
		.object({
			ids: z.array(z.string()).min(1),
			digest: z.string(),
		})
		.parse(JSON.parse(parity))
	const { ordered, additional } = frozenTopics(ids, await readTopics())
	if (topicDigest(ordered) !== digest) throw new Error('Frozen topic fields differ')
	// Native topics have no position in the final Rails list.
	additional.sort((a, b) => a.id.localeCompare(b.id))
	return [...ordered, ...additional]
}

/** The tags an author can choose from: every type, without the hidden ones. */
export async function getTags(): Promise<EditorTag[]> {
	const parity = localTagParity()
	// Next can keep serving stale topics when background verification fails.
	if (parity) return readVerifiedTopics(parity)
	return editorTags.parse(
		await db.query.tag.findMany({ where: isNull(tagTable.deletedAt) }),
	)
}

const cachedRailsTags = unstable_cache(
	async (paused: boolean) => readRailsTags(paused),
	['rails-tags'],
	{ revalidate: 60, tags: ['tags'] },
)

export async function getAllEggheadTagsCached(): Promise<Tag[]> {
	const parity = localTagParity()
	return parity ? readVerifiedTopics(parity) : cachedRailsTags(tagWritesPaused())
}

export async function getEditorTags(): Promise<EditorTag[]> {
	// Editor selections must reference existing CourseBuilder tags.
	if (!localTagParity() && !tagWritesPaused()) await cachedRailsTags(false)
	return getTags()
}

async function readRailsTags(paused: boolean): Promise<EggheadTag[]> {
	const { eggheadPgQuery } = await import('@/db/eggheadPostgres')
	const response = await fetch('https://app.egghead.io/api/v1/tags')
	const apiData = z.array(EggheadApiTagSchema).parse(await response.json())
	const allTagIds = apiData.map((tag) => tag.id)

	const tagRows = await eggheadPgQuery(`SELECT * FROM tags WHERE id = ANY($1::int[])`, [
		allTagIds,
	])

	const dbData = z.array(EggheadDbTagSchema).parse(tagRows.rows)

	// Create a map of DB data for easy lookup
	const dbDataMap = new Map(dbData.map((tag) => [tag.id, tag]))

	// Merge API data with DB data and fit into the new schema
	const mergedTags = apiData.map((apiTag): EggheadTag => {
		const { url, popularity_order, updated_at } = dbDataMap.get(apiTag.id) ?? {}
		const { id, ...tagFields } = apiTag
		return {
			id: `tag_${id}`, // Convert to string to match the new schema
			type: 'topic',
			fields: {
				...tagFields,
				url: url ?? null,
				popularity_order: popularity_order ?? null,
			},
			createdAt: updated_at ?? new Date(),
			updatedAt: updated_at ?? new Date(),
		}
	})

	if (paused) return mergedTags

	for (const checkTag of mergedTags) {
		// Finds a hidden tag too. Left out here, each load would add it again under the
		// id it still has.
		const existingTag = await db.query.tag.findFirst({
			where: eq(tagTable.id, checkTag.id),
		})
		if (!existingTag) {
			await db.insert(tagTable).values(checkTag)
		}
	}

	return mergedTags
}

const CreateTagSchema = z.object({
	type: z.literal('topic'),
	fields: z.object({
		name: z.string(),
		label: z.string().nullable(),
		description: z.string().nullish(),
		slug: z.string(),
		image_url: z.string().nullish(),
		contexts: z.array(z.string()).nullish(),
		url: z.string().nullish(),
		popularity_order: z.number().nullish(),
	}),
})

type CreateTagInput = z.infer<typeof CreateTagSchema>

export async function createTag(input: CreateTagInput): Promise<Tag> {
	if (tagWritesPaused()) throw new Error('Tag writes are paused')
	const validatedInput = CreateTagSchema.parse(input)
	const parity = localTagParity()
	if (parity) await readVerifiedTopics(parity)

	// Generate a unique ID for the new tag
	const id = `tag_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`

	// Create egghead tag
	const newTag: EggheadTag = {
		id,
		type: 'topic',
		fields: {
			name: validatedInput.fields.name,
			label: validatedInput.fields.label,
			description: validatedInput.fields.description ?? null,
			slug: validatedInput.fields.slug,
			image_url: validatedInput.fields.image_url ?? null,
			contexts: validatedInput.fields.contexts ?? [],
			url: validatedInput.fields.url ?? null,
			popularity_order: validatedInput.fields.popularity_order ?? null,
		},
		createdAt: new Date(),
		updatedAt: new Date(),
	}

	// Insert into database
	await db.insert(tagTable).values(newTag)
	revalidateTag('tags', { expire: 0 })

	return newTag
}
