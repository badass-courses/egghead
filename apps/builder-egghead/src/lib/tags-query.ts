import 'server-only'

import { db } from '@/db'
import { tag as tagTable } from '@/db/schema'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'

import {
	type EditorTag,
	EditorTagSchema,
	EggheadTag,
	EggheadTagSchema,
	Tag,
} from './tags'

const editorTags = z.array(EditorTagSchema)
const topics = z.array(EggheadTagSchema)

function tagWritesPaused() {
	return process.env.EGGHEAD_BUILDER_TAG_WRITES_PAUSED === 'true'
}

/** The tags an author can choose from: every type, without the hidden ones. */
export async function getTags(): Promise<EditorTag[]> {
	return editorTags.parse(
		await db.query.tag.findMany({
			where: isNull(tagTable.deletedAt),
			orderBy: asc(tagTable.id),
		}),
	)
}

/** The topics, without the hidden ones. */
export async function getTopics(): Promise<Tag[]> {
	return topics.parse(
		await db.query.tag.findMany({
			where: and(eq(tagTable.type, 'topic'), isNull(tagTable.deletedAt)),
			orderBy: asc(tagTable.id),
		}),
	)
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

	return newTag
}
