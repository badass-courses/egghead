import 'server-only'

import { db } from '@/db'
import {
	contentResource,
	contentResourceProduct,
	contentResourceResource,
	purchases,
} from '@/db/schema'
import { requireCanUpdateContent } from '@/server/require-content-update'
import { and, eq, inArray, sql } from 'drizzle-orm'

import { type NewEmail } from './emails'
import { createEmail } from './emails-query'

/**
 * Event reminder email writes and the purchaser lookup that feeds the sends.
 *
 * Reminder emails go to paying event purchasers, so every write here checks
 * the stored event row, and the email row where one is touched, before it
 * writes (sec-20261214-041). This module is server-only: none of it may become
 * a Next server action. The tRPC events router is the guarded entry point.
 */

function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error)
}

function errorStack(error: unknown) {
	return error instanceof Error ? error.stack : undefined
}

/**
 * Attaches a reminder email resource to an event
 * @param eventId - The ID of the event
 * @param emailResourceId - The ID of the email resource to attach
 * @param hoursInAdvance - Number of hours before the event to send the reminder (optional - will preserve existing if not specified)
 * @param detachExisting - Whether to detach existing reminder emails before attaching new one (default: false)
 * @returns True if successful, false otherwise
 */
export async function attachReminderEmailToEvent(
	eventId: string,
	emailResourceId: string,
	hoursInAdvance?: number,
	detachExisting: boolean = false,
) {
	// Outside the try: a refusal must reach the caller, not become `null`.
	// Attaching sends this email to the event's purchasers, so the caller must
	// be able to update both the event and the email.
	await requireCanUpdateContent(eventId)
	await requireCanUpdateContent(emailResourceId)

	try {
		// Validate that the emailResourceId exists and is of type 'email'
		const emailResource = await db.query.contentResource.findFirst({
			where: and(
				eq(contentResource.id, emailResourceId),
				eq(contentResource.type, 'email'),
			),
		})

		if (!emailResource) {
			console.error('event.reminder-email.attach.invalid-email', {
				eventId,
				emailResourceId,
				error: 'Email resource not found or not of type email',
			})
			throw new Error(
				`Email resource with id ${emailResourceId} not found or not of type 'email'`,
			)
		}

		// If hoursInAdvance is not specified, try to find existing metadata for this email
		let finalHoursInAdvance = hoursInAdvance
		if (finalHoursInAdvance === undefined) {
			const existingEmailRef = await db.query.contentResourceResource.findFirst(
				{
					where: and(
						eq(contentResourceResource.resourceId, emailResourceId),
						eq(
							sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
							'event-reminder',
						),
					),
				},
			)

			finalHoursInAdvance = existingEmailRef?.metadata?.hoursInAdvance || 24
		}

		// Execute delete and insert operations in a transaction for atomicity
		const result = await db.transaction(async (tx) => {
			let detachedCount = 0

			// Only detach existing reminder emails if explicitly requested
			if (detachExisting) {
				// Use join to optimize query performance instead of subquery
				const existingReminderEmails = await tx
					.select({
						resourceOfId: contentResourceResource.resourceOfId,
						resourceId: contentResourceResource.resourceId,
					})
					.from(contentResourceResource)
					.innerJoin(
						contentResource,
						eq(contentResource.id, contentResourceResource.resourceId),
					)
					.where(
						and(
							eq(contentResourceResource.resourceOfId, eventId),
							eq(contentResource.type, 'email'),
							eq(
								sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
								'event-reminder',
							),
						),
					)

				// If there are existing reminder emails, detach them
				if (existingReminderEmails.length > 0) {
					for (const existingEmail of existingReminderEmails) {
						await tx
							.delete(contentResourceResource)
							.where(
								and(
									eq(contentResourceResource.resourceOfId, eventId),
									eq(
										contentResourceResource.resourceId,
										existingEmail.resourceId,
									),
									eq(
										sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
										'event-reminder',
									),
								),
							)

						detachedCount++
					}
				}
			}

			// Now attach the new reminder email
			const insertResult = await tx.insert(contentResourceResource).values({
				resourceOfId: eventId,
				resourceId: emailResourceId,
				metadata: {
					type: 'event-reminder',
					hoursInAdvance: finalHoursInAdvance,
				},
			})

			return { insertResult, detachedCount }
		})

		// Log success after transaction completes
		if (result.detachedCount > 0) {
			console.log('event.reminder-email.existing-detached', {
				eventId,
				detachedCount: result.detachedCount,
			})
		}

		console.log('event.reminder-email.attached', {
			eventId,
			emailResourceId,
			hoursInAdvance: finalHoursInAdvance,
		})

		return result.insertResult
	} catch (error) {
		console.error('event.reminder-email.attach.failed', {
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			eventId,
			emailResourceId,
		})
		return null
	}
}

/**
 * Detaches a reminder email resource from an event
 * @param eventId - The ID of the event
 * @param emailResourceId - The ID of the email resource to detach
 * @returns True if successful, false otherwise
 */
export async function detachReminderEmailFromEvent(
	eventId: string,
	emailResourceId: string,
) {
	// Detaching deletes only the event's link row, so the event is what's checked.
	await requireCanUpdateContent(eventId)

	try {
		await db
			.delete(contentResourceResource)
			.where(
				and(
					eq(contentResourceResource.resourceOfId, eventId),
					eq(contentResourceResource.resourceId, emailResourceId),
					eq(
						sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
						'event-reminder',
					),
				),
			)

		console.log('event.reminder-email.detached', {
			eventId,
			emailResourceId,
		})

		return true
	} catch (error) {
		console.error('event.reminder-email.detach.failed', {
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			eventId,
			emailResourceId,
		})
		return false
	}
}

export async function createAndAttachReminderEmailToEvent(
	eventId: string,
	input: NewEmail,
	hoursInAdvance: number = 24,
	detachExisting: boolean = false,
) {
	// Refuse before the email is created, not just before it's attached.
	await requireCanUpdateContent(eventId)

	const reminderEmail = await createEmail(input)
	if (!reminderEmail) {
		throw new Error('Failed to create reminder email')
	}
	const result = await attachReminderEmailToEvent(
		eventId,
		reminderEmail.id,
		hoursInAdvance,
		detachExisting,
	)

	if (!result) {
		throw new Error('Failed to attach reminder email to event')
	}
	return reminderEmail
}

/**
 * Updates the hoursInAdvance for an attached reminder email
 * @param eventId - The ID of the event
 * @param emailResourceId - The ID of the email resource
 * @param hoursInAdvance - Number of hours before the event to send the reminder
 * @returns True if successful, false otherwise
 */
export async function updateReminderEmailHours(
	eventId: string,
	emailResourceId: string,
	hoursInAdvance: number,
) {
	// Retiming changes only the event's link row, so the event is what's checked.
	await requireCanUpdateContent(eventId)

	try {
		const result = await db
			.update(contentResourceResource)
			.set({
				metadata: {
					type: 'event-reminder',
					hoursInAdvance,
				},
			})
			.where(
				and(
					eq(contentResourceResource.resourceOfId, eventId),
					eq(contentResourceResource.resourceId, emailResourceId),
					eq(
						sql`JSON_EXTRACT (${contentResourceResource.metadata}, "$.type")`,
						'event-reminder',
					),
				),
			)

		console.log('event.reminder-email.hours-updated', {
			eventId,
			emailResourceId,
			hoursInAdvance,
		})

		return result
	} catch (error) {
		console.error('event.reminder-email.hours-update.failed', {
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			eventId,
			emailResourceId,
			hoursInAdvance,
		})
		return null
	}
}

/**
 * Get subscribers for an event who should receive reminder emails
 * Based on users who purchased products associated with the event
 * Handles both individual events and child events within event-series
 *
 * @param eventId - The ID of the event (can be individual event or child event in a series)
 * @returns Array of users who purchased the event and should receive reminder emails
 */
export async function getEventPurchasers(
	eventId: string,
): Promise<Array<{ id: string; email: string; name?: string }>> {
	try {
		// First, try to find products associated directly with this event
		let eventProducts = await db.query.contentResourceProduct.findMany({
			where: eq(contentResourceProduct.resourceId, eventId),
			with: {
				product: true,
			},
		})

		// If no products found, check if this event is a child of an event-series
		if (eventProducts.length === 0) {
			// Check if this event is a child resource of an event-series
			// Check if this event is a child resource of an event-series
			const parentEventSeries =
				await db.query.contentResourceResource.findFirst({
					where: eq(contentResourceResource.resourceId, eventId),
					with: {
						resourceOf: true, // This should be the parent event-series
					},
				})

			if (parentEventSeries?.resourceOf?.type === 'event-series') {
				console.log('event.subscribers.checking-parent-series', {
					eventId,
					parentEventSeriesId: parentEventSeries.resourceOfId,
					message:
						'Event is child of event-series, checking parent for products',
				})

				// Get products associated with the parent event-series
				eventProducts = await db.query.contentResourceProduct.findMany({
					where: eq(
						contentResourceProduct.resourceId,
						parentEventSeries.resourceOfId,
					),
					with: {
						product: true,
					},
				})
			}
		}

		if (eventProducts.length === 0) {
			console.log('event.subscribers.no-products', {
				eventId,
				message:
					'No products associated with this event or its parent event-series',
			})
			return []
		}

		const productIds = eventProducts.map((ep) => ep.productId)

		// Find all purchases of these products
		const eventPurchases = await db.query.purchases.findMany({
			where: and(
				inArray(purchases.productId, productIds),
				eq(purchases.status, 'Valid'),
			),
			with: {
				user: true,
			},
		})

		if (eventPurchases.length === 0) {
			console.log('event.subscribers.no-purchases', {
				eventId,
				productIds,
				message: 'No purchases found for event products',
			})
			return []
		}

		// Extract unique users (in case someone bought multiple products for the same event)
		// Extract unique users (in case someone bought multiple products for the same event)
		const uniqueUsers = new Map<
			string,
			{ id: string; email: string; name?: string }
		>()

		for (const purchase of eventPurchases) {
			if (purchase.user && purchase.user.email) {
				uniqueUsers.set(purchase.user.id, {
					id: purchase.user.id,
					email: purchase.user.email,
					name: purchase.user.name || undefined,
				})
			}
		}

		const subscribers = Array.from(uniqueUsers.values())

		console.log('event.subscribers.found', {
			eventId,
			productIds,
			totalPurchases: eventPurchases.length,
			uniqueSubscribers: subscribers.length,
			foundViaParentSeries: eventProducts.some(
				(ep) =>
					// Check if any product was found via parent series (resourceId != eventId)
					ep.resourceId !== eventId,
			),
		})

		return subscribers
	} catch (error) {
		console.error('event.subscribers.error', {
			eventId,
			error: errorMessage(error),
			stack: errorStack(error),
		})

		// Return empty array on error to prevent reminder system from crashing
		return []
	}
}
