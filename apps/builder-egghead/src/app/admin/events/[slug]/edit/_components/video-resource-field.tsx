'use client'

import * as React from 'react'
import { ContentVideoResourceField } from '@/components/content/content-video-resource-field'
import type { Event, EventSeries } from '@/lib/events'
import type { UseFormReturn } from 'react-hook-form'

import {
	VideoResource,
	type ContentResource,
} from '@coursebuilder/core/schemas'

/**
 * A specialized video resource field component for posts
 * Wraps the generic ContentVideoResourceField with post-specific functionality
 */
export const VideoResourceField: React.FC<{
	form: UseFormReturn<Event | EventSeries>
	event: Event | EventSeries
	videoResource?: VideoResource | null
	uploadedVideoId: React.RefObject<string | null>
	initialVideoResourceId?: string | null
	label?: string
}> = ({
	form,
	event,
	videoResource,
	uploadedVideoId,
	initialVideoResourceId,
	label = 'Video',
}) => {
	async function handleVideoUpdate(
		resourceId: string,
		videoResourceId: string,
		additionalFields: any,
	) {
		// Update the form state
		form.setValue('fields.videoResourceId' as any, videoResourceId)

		// If we have thumbnail time, save it to the post
		if (additionalFields?.thumbnailTime) {
			form.setValue(
				'fields.thumbnailTime' as any,
				additionalFields.thumbnailTime,
			)
		}
	}

	return (
		<ContentVideoResourceField
			videoResource={videoResource}
			uploadedVideoId={uploadedVideoId}
			resource={event}
			form={form}
			label={label}
			thumbnailEnabled={true}
			showTranscript={true}
			onVideoUpdate={handleVideoUpdate}
		/>
	)
}
