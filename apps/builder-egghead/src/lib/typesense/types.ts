import { EggheadTagSchema } from '@/lib/tags'
import * as z from 'zod'

/**
 * Schema for TypeSense instructor data
 */
export const TypesenseInstructorSchema = z.object({
	id: z.union([z.string(), z.number()]).optional(),
	name: z.string().optional(),
	first_name: z.string().optional(),
	last_name: z.string().optional(),
	full_name: z.string().optional(),
	avatar_url: z.string().url().optional(),
})

/**
 * Schema for TypeSense post data
 */
export const TypesensePostSchema = z.object({
	type: z.string().optional(),
	id: z.string().optional(),
	name: z.string().optional(),
	title: z.string().optional(),
	slug: z.string().optional(),
	externalId: z.string().optional(),
	description: z.string().optional(),
	summary: z.string().optional(),
	image: z.string().optional(),
	_tags: z.array(z.string()).optional(),
	primary_tag: EggheadTagSchema.optional(),
	primary_tag_image_url: z.string().optional(),
	instructor: TypesenseInstructorSchema.optional(),
	instructor_name: z.string().optional(),
	instructor_url: z.string().url().optional(),
	path: z.string().optional(),
	published_at_timestamp: z.number().nullish(),
	belongs_to_resource: z.union([z.string(), z.number()]).nullish(),
	belongs_to_resource_title: z.string().optional(),
	belongs_to_resource_slug: z.string().optional(),
	resources: z
		.array(
			z.object({
				id: z.string(),
				title: z.string(),
				slug: z.string(),
				eggheadPlaylistId: z.number().nullish(),
			}),
		)
		.optional(),
})

/**
 * Schema for TypeSense resource data
 */
export const TypesenseResourceSchema = z.object({
	id: z.string(),
	externalId: z.string(),
	title: z.string(),
	slug: z.string(),
	summary: z.string(),
	state: z.string(),
	description: z.string(),
	name: z.string(),
	path: z.string(),
	type: z.string(),
	instructor_name: z.string(),
	instructor: z.object({
		full_name: z.string(),
	}),
	image: z.string(),
	published_at_timestamp: z.number(),
	updated_at_timestamp: z.number(),
})

/**
 * Map of attribute names to user-friendly labels
 */
export const attributeLabelMap: {
	[K in keyof z.infer<typeof TypesenseResourceSchema>]: string
} = {
	instructor_name: 'Instructor',
	description: 'Description',
	title: 'Title',
	summary: 'Summary',
	type: 'Type',
	state: 'State',
	externalId: 'External ID',
	id: 'ID',
	image: 'Image',
	instructor: 'Instructor',
	name: 'Name',
	path: 'Path',
	published_at_timestamp: 'Published At',
	updated_at_timestamp: 'Updated At',
	slug: 'Slug',
} as const

/**
 * TypeSense resource type
 */
export type TypesenseResource = z.infer<typeof TypesenseResourceSchema>

/**
 * TypeSense post type
 */
export type TypesensePost = z.infer<typeof TypesensePostSchema>

/**
 * TypeSense instructor type
 */
export type TypesenseInstructor = z.infer<typeof TypesenseInstructorSchema>

// Mirrors the canonical learner search collection. Typesense reserves id
// implicitly, so it need not appear in the returned field list.
export const stagedSearchFields = {
	title: 'string',
	slug: 'string',
	type: 'string',
	path: 'string',
	canonicalPath: 'string',
	legacyPaths: 'string[]',
	description: 'string',
	summary: 'string',
	body: 'string',
	instructorNames: 'string[]',
	instructorKeys: 'string[]',
	visibility: 'string',
	state: 'string',
	courseLinked: 'bool',
	isProContent: 'bool',
	freeForever: 'bool',
	parentResources: 'object[]',
	created_at_timestamp: 'int64',
	updated_at_timestamp: 'int64',
} as const

export const SearchPostFields = z.object({
	title: z.string().min(1),
	slug: z.string().min(1),
	postType: z.enum(['lesson', 'course', 'podcast', 'article']),
	body: z.string().nullish(),
	description: z.string().nullish(),
	summary: z.string().nullish(),
	primaryTagId: z.string().nullish(),
	podcastShowSlug: z.string().nullish(),
	contentResourceKind: z.string().nullish(),
	publishedAt: z.coerce.date().nullish(),
	published_at: z.coerce.date().nullish(),
	eggheadLessonId: z.coerce.number().nullish(),
	eggheadPlaylistId: z.coerce.number().nullish(),
	isProContent: z.boolean().nullish(),
	is_pro_content: z.boolean().nullish(),
	freeAccess: z.boolean().nullish(),
	free_forever: z.boolean().nullish(),
	access: z.string().nullish(),
	freeForever: z.boolean().nullish(),
})
