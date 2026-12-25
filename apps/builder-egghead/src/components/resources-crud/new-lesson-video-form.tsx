import * as React from 'react'
import { useRouter } from 'next/navigation'
import { VideoUploader } from '@/components/resources-crud/video-uploader'
import { pollVideoResource } from '@/utils/poll-video-resource'

export function NewLessonVideoForm({
	parentResourceId,
	onVideoUploadCompleted,
}: {
	parentResourceId: string
	onVideoUploadCompleted: (videoResourceId: string) => void
}) {
	const router = useRouter()

	async function handleSetVideoResourceId(videoResourceId: string) {
		onVideoUploadCompleted(videoResourceId)
		try {
			await pollVideoResource(videoResourceId).next()
		} catch (error) {
			// The editor keeps asking about the video itself.
			console.error('Stopped waiting for the uploaded video:', error)
		}
		router.refresh()
	}

	return (
		<VideoUploader
			setVideoResourceId={handleSetVideoResourceId}
			parentResourceId={parentResourceId}
		/>
	)
}
