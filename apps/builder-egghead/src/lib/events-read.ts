import 'server-only'

import { courseBuilderAdapter, db } from '@/db'
import {
	contentResource,
	contentResourceResource,
	contentResourceTag,
} from '@/db/schema'
import { EventSchema, EventSeriesSchema } from '@/lib/events'
import { and, asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { EmailSchema } from './emails'
import { getMinimalProductInfoWithoutUser } from './posts/read'

export async function getEventOrEventSeries(eventIdOrSlug: string) {
	const eventData = await courseBuilderAdapter.getEvent(eventIdOrSlug, {
		withResources: true,
		withTags: true,
		withProducts: true,
		withPricing: true,
	})

	let parsedEvent
	if (eventData?.type === 'event') {
		parsedEvent = EventSchema.safeParse(eventData)
	} else if (eventData?.type === 'event-series') {
		parsedEvent = EventSeriesSchema.safeParse(eventData)
	} else {
		console.error('Error parsing event', eventData)
		return null
	}
	if (!parsedEvent.success) {
		console.error('Error parsing event', eventData)
		return null
	}

	return parsedEvent.data
}

export async function getAllEvents() {
	const events = await db.query.contentResource.findMany({
		where: eq(contentResource.type, 'event'),
	})

	const parsedEvents = z.array(EventSchema).safeParse(events)

	if (!parsedEvents.success) {
		console.error('Error parsing events', events)
		return []
	}
	if (!parsedEvents.success) {
		console.error('Error parsing events', events)
		return []
	}

	return parsedEvents.data
	return parsedEvents.data
}

/**
 * Retrieves a list of event and event-like post IDs that are either past or sold out.
 * This is used to filter these items from search results or recommendations.
 * It checks:
 *  - `fields.endsAt` to determine if an event has concluded.
 *  - `fields.startsAt` (if `endsAt` is not present) for past all-day or multi-day events.
 *  - Product availability via `getProductForPost` to identify sold-out events.
 * @returns {Promise<string[]>} A promise that resolves to an array of excluded event/post IDs.
 * Retrieves a list of event and event-like post IDs that are either past or sold out.
 * This is used to filter these items from search results or recommendations.
 * It checks:
 *  - `fields.endsAt` to determine if an event has concluded.
 *  - `fields.startsAt` (if `endsAt` is not present) for past all-day or multi-day events.
 *  - Product availability via `getProductForPost` to identify sold-out events.
 * @returns {Promise<string[]>} A promise that resolves to an array of excluded event/post IDs.
 */
export async function getPastEventIds() {
	const actualEvents = await getAllEvents()

	const postsAsEvents = await db.query.contentResource.findMany({
		where: and(
			eq(contentResource.type, 'post'),
			// eq(sql`JSON_EXTRACT (${contentResource.fields}, "$.postType")`, 'event'),
		),
	})
	const allEventLikeItems: Array<{ id: string; fields: any }> = [
		...(actualEvents as any[]),
		...(postsAsEvents as any[]),
	]
	const excludedEventIds: string[] = []
	const now = new Date()

	for (const item of allEventLikeItems) {
		// Ensure fields is not null, which it shouldn't be based on schema defaults
		const fields = item.fields || {}
		if (fields.endsAt && new Date(fields.endsAt) < now) {
			excludedEventIds.push(item.id)
			continue
		}

		// If there's no endsAt, check startsAt for past events (e.g., all-day events that have passed)
		// If there's no endsAt, check startsAt for past events (e.g., all-day events that have passed)
		if (!fields.endsAt && fields.startsAt && new Date(fields.startsAt) < now) {
			excludedEventIds.push(item.id)
			continue
		}
	}

	return excludedEventIds
}

/**
 * Retrieves a list of event and event-like post IDs that are either past or sold out.
 * This is used to filter these items from search results or recommendations.
 * It checks:
 *  - `fields.endsAt` to determine if an event has concluded.
 *  - `fields.startsAt` (if `endsAt` is not present) for past all-day or multi-day events.
 *  - Product availability via `getProductForPost` to identify sold-out events.
 * @returns {Promise<string[]>} A promise that resolves to an array of excluded event/post IDs.
 * Retrieves a list of event and event-like post IDs that are either past or sold out.
 * This is used to filter these items from search results or recommendations.
 * It checks:
 *  - `fields.endsAt` to determine if an event has concluded.
 *  - `fields.startsAt` (if `endsAt` is not present) for past all-day or multi-day events.
 *  - Product availability via `getProductForPost` to identify sold-out events.
 * @returns {Promise<string[]>} A promise that resolves to an array of excluded event/post IDs.
 */
export async function getSoldOutOrPastEventIds(): Promise<string[]> {
	const actualEvents = await getAllEvents()

	const postsAsEvents = await db.query.contentResource.findMany({
		where: and(
			eq(contentResource.type, 'post'),
			// eq(sql`JSON_EXTRACT (${contentResource.fields}, "$.postType")`, 'event'),
		),
	})

	const allEventLikeItems: Array<{ id: string; fields: any }> = [
		...(actualEvents as any[]),
		...(postsAsEvents as any[]),
	]
	const excludedEventIds: string[] = []
	const now = new Date()

	for (const item of allEventLikeItems) {
		// Ensure fields is not null, which it shouldn't be based on schema defaults
		const fields = item.fields || {}
		if (fields.endsAt && new Date(fields.endsAt) < now) {
			excludedEventIds.push(item.id)
			continue
		}

		// If there's no endsAt, check startsAt for past events (e.g., all-day events that have passed)
		if (!fields.endsAt && fields.startsAt && new Date(fields.startsAt) < now) {
			excludedEventIds.push(item.id)
			continue
		}

		const productInfo = await getMinimalProductInfoWithoutUser(item.id)

		// we can sell more seats than we have available via coupons or team seats,
		// so we need to check if the total quantity is -1 (which means unlimited)
		if (
			productInfo &&
			productInfo.quantityAvailable <= 0 &&
			productInfo.totalQuantity !== -1
		) {
			excludedEventIds.push(item.id)
		}
	}

	return excludedEventIds
}

export async function getActiveEvents() {
	const excludedEventIds = await getSoldOutOrPastEventIds()

	const events = await db.query.contentResource.findMany({
		where: and(
			eq(contentResource.type, 'event'),
			excludedEventIds.length > 0
				? sql`${contentResource.id} NOT IN ${excludedEventIds}`
				: undefined,
		),
		orderBy: asc(sql`JSON_EXTRACT (${contentResource.fields}, "$.startsAt")`),
		with: {
			resources: {
				with: {
					resource: true,
				},
				orderBy: asc(contentResourceResource.position),
			},
			tags: {
				with: {
					tag: true,
				},
				orderBy: asc(contentResourceTag.position),
			},
			resourceProducts: {
				with: {
					product: {
						with: {
							price: true,
						},
					},
				},
			},
		},
	})

	const mappedParsedEvents = events.map((event) => {
		const p = EventSchema.safeParse(event)

		if (!p.success) {
			console.error('Error parsing active events-----', event, p.error)
			return null
		}

		return p.data
	})

	console.log('mappedParsedEvents', { mappedParsedEvents })
	const parsedEvents = z.array(EventSchema).safeParse(events)

	if (!parsedEvents.success) {
		console.error('Error parsing active events', events)
		return []
	}
	if (!parsedEvents.success) {
		console.error('Error parsing active events', events)
		return []
	}

	return parsedEvents.data
	return parsedEvents.data
}

/**
 * Gets the reminder email attached to an event
 * @param eventId - The ID of the event
 * @returns The email resource or null if none attached
 */
export async function getEventReminderEmail(eventId: string) {
	try {
		const reminderEmail = await db.query.contentResourceResource.findFirst({
			where: and(
				eq(contentResourceResource.resourceOfId, eventId),
				eq(
					sql`(SELECT type FROM ${contentResource} WHERE id = ${contentResourceResource.resourceId})`,
					'email',
				),
				eq(
					sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
					'event-reminder',
				),
			),
			with: {
				resource: true,
			},
		})

		return reminderEmail?.resource || null
	} catch (error) {
		console.error('event.reminder-email.get.failed', {
			error: error instanceof Error ? error.message : String(error),
			eventId,
		})
		return null
	}
}

export async function getEventReminderEmails(eventId: string) {
	const reminderEmailsRefs = await db.query.contentResourceResource.findMany({
		where: and(
			eq(contentResourceResource.resourceOfId, eventId),
			eq(
				sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
				'event-reminder',
			),
		),
		orderBy: asc(contentResourceResource.createdAt),
		with: {
			resource: {
				with: {
					resources: {
						with: {
							resource: true,
						},
					},
				},
			},
		},
	})

	const reminderEmails = await Promise.all(
		reminderEmailsRefs.map(async (ref) => {
			const email = ref.resource
			return email
		}),
	)

	const parsedReminderEmails = z.array(EmailSchema).safeParse(reminderEmails)
	if (!parsedReminderEmails.success) {
		console.error('Error parsing reminder emails', reminderEmails)
		return []
	}

	return parsedReminderEmails.data
}

export async function getAllReminderEmails() {
	const reminderEmailsRefs = await db.query.contentResourceResource.findMany({
		where: and(
			eq(
				sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
				'event-reminder',
			),
		),
		orderBy: asc(contentResourceResource.createdAt),
		with: {
			resource: {
				with: {
					resources: {
						with: {
							resource: true,
						},
					},
				},
			},
		},
	})

	const reminderEmails = await Promise.all(
		reminderEmailsRefs.map(async (ref) => {
			const email = ref.resource
			return email
		}),
	)

	const parsedReminderEmails = z.array(EmailSchema).safeParse(reminderEmails)
	if (!parsedReminderEmails.success) {
		console.error('Error parsing reminder emails', reminderEmails)
		return {
			emails: [],
			refs: [],
		}
	}

	// remove duplicates
	const uniqueReminderEmails = parsedReminderEmails.data.filter(
		(email, index, self) => index === self.findIndex((t) => t.id === email.id),
	)

	const uniqueRefs = reminderEmailsRefs.filter(
		(ref, index, self) =>
			index ===
			self.findIndex(
				(t) =>
					t.resourceId === ref.resourceId &&
					t.resourceOfId === ref.resourceOfId,
			),
	)

	return { emails: uniqueReminderEmails || [], refs: uniqueRefs || [] }
}
