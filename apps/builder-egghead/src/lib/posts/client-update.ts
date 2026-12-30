import 'server-only'

import {
	Post,
	PostAccessSchema,
	PostStateSchema,
	PostTitleSchema,
	PostTypeSchema,
	PostVisibilitySchema,
} from '@/lib/posts'
import { z } from 'zod'

// Fields accepted by the storage writer. Device input is validated by the content contract.
export const ClientPostUpdateSchema = z.object({
	id: z.string(),
	fields: z.object({
		title: PostTitleSchema,
		postType: PostTypeSchema.optional(),
		body: z.string().nullish(),
		description: z.string().nullish(),
		summary: z.string().nullish(),
		visibility: PostVisibilitySchema.optional(),
		access: PostAccessSchema.optional(),
		state: PostStateSchema.optional(),
		image: z.string().nullish(),
		ogImage: z.string().nullish(),
		github: z.string().nullish(),
		gitpod: z.string().nullish(),
	}),
	videoResourceId: z.string().nullish(),
})
export type ClientPostUpdate = z.infer<typeof ClientPostUpdateSchema>

export const sentAccess = (currentPost: Post, { fields }: ClientPostUpdate) =>
	fields.access === currentPost.fields.access ? undefined : fields.access
