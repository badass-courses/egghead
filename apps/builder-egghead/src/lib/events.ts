import { z } from 'zod'

import {
	ContentResourceProductSchema,
	ContentResourceSchema,
	ResourceStateSchema,
	ResourceVisibilitySchema,
} from '@coursebuilder/core/schemas/content-resource-schema'

/**
 * @description Event-specific field validation schema
 */
export const EventFieldsSchema = z.object({
	startsAt: z.string().datetime().nullish(),
	endsAt: z.string().datetime().nullish(),
	timezone: z.string().default('America/Los_Angeles').nullish(),
	attendeeInstructions: z.string().nullish(),
})

/**
 * @description Schema for time-bound events like workshops, webinars, and live sessions
 */
export const EventSchema = ContentResourceSchema.merge(
	z.object({
		videoResourceId: z.string().optional().nullable(),
		tags: z.array(z.any()).default([]),
		resourceProducts: z
			.array(ContentResourceProductSchema)
			.default([])
			.nullish(),
		fields: z.object({
			body: z.string().nullish(),
			title: z.string().min(2).max(90),
			description: z.string().optional(),
			details: z.string().optional(),
			slug: z.string(),
			state: ResourceStateSchema.default('draft'),
			visibility: ResourceVisibilitySchema.default('unlisted'),
			...EventFieldsSchema.shape,
			image: z.string().optional(),
			socialImage: z
				.object({
					type: z.string(),
					url: z.string().url(),
				})
				.optional(),
			calendarId: z.string().optional(),
			registrationUrl: z.union([z.string().url(), z.literal('')]).optional(),
			ctaLabel: z.string().max(60).optional(),
			thumbnailTime: z.number().nullish(),
			featured: z.boolean().default(false).optional(),
		}),
	}),
)

export type Event = z.infer<typeof EventSchema>

/**
 * @description Schema for event series that contain multiple related events
 */
export const EventSeriesSchema = ContentResourceSchema.merge(
	z.object({
		videoResourceId: z.string().optional().nullable(),
		tags: z.array(z.any()).default([]),
		fields: z.object({
			body: z.string().nullish(),
			title: z.string().min(2).max(90),
			description: z.string().optional(),
			slug: z.string(),
			state: ResourceStateSchema.default('draft'),
			visibility: ResourceVisibilitySchema.default('unlisted'),
			image: z.string().optional(),
			socialImage: z
				.object({
					type: z.string(),
					url: z.string().url(),
				})
				.optional(),
			thumbnailTime: z.number().nullish(),
			attendeeInstructions: z.string().nullish(),
		}),
	}),
)

export type EventSeries = z.infer<typeof EventSeriesSchema>
