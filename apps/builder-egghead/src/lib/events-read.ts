import 'server-only'

import { courseBuilderAdapter } from '@/db'
import { EventSchema, EventSeriesSchema } from '@/lib/events'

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
