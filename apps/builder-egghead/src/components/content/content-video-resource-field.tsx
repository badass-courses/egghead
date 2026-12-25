'use client'

import * as React from 'react'
import { Suspense } from 'react'
import Image from 'next/image'
import { useRouter } from 'next/navigation'
import { LessonPlayer } from '@/app/(content)/_components/lesson-player'
import { SimplePostPlayer } from '@/app/(content)/posts/_components/post-player'
import { VideoIsStuck } from '@/components/content/video-is-stuck'
import { VideoUploader } from '@/components/resources-crud/video-uploader'
import Spinner from '@/components/spinner'
import { useEditorVideo } from '@/hooks/use-editor-video'
import { TranscriptDialog } from '@/transcript-editor/transcript-dialog'
import { api } from '@/trpc/react'
import { nextVideo } from '@/utils/next-video'
import type { MuxPlayerRefAttributes } from '@mux/mux-player-react'
import { Shuffle, TrashIcon, Unlink } from 'lucide-react'
import type { UseFormReturn } from 'react-hook-form'

import { VideoResource } from '@coursebuilder/core/schemas'
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	FormDescription,
	FormLabel,
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from '@coursebuilder/ui'

/**
 * Base interface that any content resource must implement
 */
interface ContentResourceBase {
	id: string
	fields: {
		[key: string]: any
		title?: string
		thumbnailTime?: number | null
	}
}

/**
 * Props interface for the ContentVideoResourceField component
 */
interface ContentVideoResourceFieldProps<T extends ContentResourceBase> {
	/**
	 * The content resource (post, lesson, solution, etc.)
	 */
	resource: T

	/**
	 * The form instance from react-hook-form
	 */
	form: UseFormReturn<any>

	/**
	 * Video resource object to display
	 */
	videoResource?: VideoResource | null

	/**
	 * The last upload, until the page's own data has caught up with it. The
	 * caller keeps it somewhere a refresh doesn't reset.
	 */
	uploadedVideoId: React.RefObject<string | null>

	/**
	 * Label to display for the video field
	 */
	label?: string

	/**
	 * Callback when video is updated
	 * Receives resource ID, video resource ID, and optional additional fields
	 */
	onVideoUpdate?: (
		resourceId: string,
		videoResourceId: string,
		additionalFields?: Record<string, any>,
	) => Promise<void>

	/**
	 * Whether thumbnail selection is enabled
	 */
	thumbnailEnabled?: boolean

	/**
	 * Whether to show transcript
	 */
	showTranscript?: boolean

	/**
	 * Optional className to apply to the container
	 */
	className?: string

	/**
	 * Whether video is required
	 */
	required?: boolean
}

/**
 * A generic video resource field component that works with any content resource
 * Handles video upload, replacement, and optionally thumbnail selection
 */
export const ContentVideoResourceField = <T extends ContentResourceBase>({
	resource,
	form,
	videoResource: initialVideoResource,
	uploadedVideoId,
	label = 'Video',
	thumbnailEnabled = false,
	showTranscript = true,
	className = '',
	required = false,
	onVideoUpdate,
}: ContentVideoResourceFieldProps<T>) => {
	const router = useRouter()
	const [videoResourceId, setVideoResourceId] = React.useState(
		() => nextVideo(uploadedVideoId.current, initialVideoResource?.id).id,
	)

	const { setValue } = form
	React.useEffect(() => {
		const uploaded = uploadedVideoId.current
		const next = nextVideo(uploaded, initialVideoResource?.id)
		uploadedVideoId.current = next.uploaded
		setVideoResourceId(next.id)
		// A refresh rebuilds the form from the saved field, which only a Save
		// updates. That is so even once the upload is attached.
		if (uploaded) setValue('fields.videoResourceId', uploaded)
	}, [initialVideoResource?.id, uploadedVideoId, setValue])

	const { videoResource, waitingFor, slow, failed, reprocess } =
		useEditorVideo(videoResourceId)

	const [videoUploadStatus, setVideoUploadStatus] = React.useState<
		'loading' | 'finalizing upload'
	>('loading')

	const [replacingVideo, setReplacingVideo] = React.useState(false)
	const [showDetachConfirmation, setShowDetachConfirmation] =
		React.useState(false)

	// Reference for player when thumbnail functionality is enabled
	const playerRef = React.useRef<MuxPlayerRefAttributes>(null)
	const [thumbnailTime, setThumbnailTime] = React.useState(
		form.watch('fields.thumbnailTime') || 0,
	)

	const { mutateAsync: detachFromPost } =
		api.videoResources.detachFromPost.useMutation()

	const handleUploaded = (videoResourceId: string) => {
		setReplacingVideo(false)
		setVideoUploadStatus('finalizing upload')
		uploadedVideoId.current = videoResourceId
		setVideoResourceId(videoResourceId)
		form.setValue('fields.videoResourceId', videoResourceId)
	}

	const handleDetachVideo = async () => {
		if (videoResource?.id) {
			try {
				await detachFromPost({
					postId: resource.id,
					videoResourceId: videoResource.id,
				})

				uploadedVideoId.current = null
				setVideoResourceId(undefined)
				form.setValue('fields.videoResourceId', undefined)
			} catch (error) {
				console.error('Failed to detach video:', error)
			} finally {
				setShowDetachConfirmation(false)
			}
		}
	}

	return (
		<TooltipProvider>
			<div className={className}>
				{videoResource?.id || videoResourceId ? (
					replacingVideo ? (
						<div className="-mt-7">
							<VideoUploader
								parentResourceId={resource.id}
								setVideoResourceId={handleUploaded}
							/>
							<div className="flex items-center gap-1 border-b px-4 py-2">
								<Button
									variant="secondary"
									size={'sm'}
									type="button"
									onClick={() => setReplacingVideo(false)}
								>
									Cancel Replace Video
								</Button>
							</div>
						</div>
					) : (
						<>
							{videoResource && videoResource.state === 'ready' ? (
								<div className="-mt-5 border-b">
									<div className="flex items-center justify-center">
										{thumbnailEnabled ? (
											<SimplePostPlayer
												className="aspect-video h-auto w-full"
												ref={playerRef}
												thumbnailTime={form.watch('fields.thumbnailTime') || 0}
												handleVideoTimeUpdate={(e: Event) => {
													const currentTime = (e.target as HTMLMediaElement)
														.currentTime
													if (currentTime) {
														setThumbnailTime(currentTime)
													}
												}}
												videoResource={videoResource}
											/>
										) : (
											<LessonPlayer
												title={resource.fields?.title}
												videoResource={videoResource}
											/>
										)}
									</div>
									<div className="flex items-center gap-1 overflow-x-auto px-4 py-2 md:overflow-x-visible">
										<Button
											variant="outline"
											size={'sm'}
											type="button"
											onClick={() => setReplacingVideo(true)}
										>
											Replace Video
										</Button>
										{showTranscript && (
											<TranscriptDialog
												transcript={videoResource.transcript}
												isProcessing={waitingFor === 'transcript'}
												slow={slow}
												onReprocess={reprocess}
											/>
										)}
										{thumbnailEnabled && (
											<Tooltip delayDuration={0}>
												<div className="flex items-center">
													<TooltipTrigger asChild>
														<Button
															type="button"
															className="rounded-r-none border-r-0"
															disabled={thumbnailTime === 0}
															onClick={async () => {
																form.setValue(
																	'fields.thumbnailTime',
																	thumbnailTime,
																)

																if (onVideoUpdate) {
																	await onVideoUpdate(
																		resource.id,
																		videoResource.id,
																		{ thumbnailTime },
																	)
																}
															}}
															variant="outline"
															size={'sm'}
														>
															<span>Set Thumbnail</span>
														</Button>
													</TooltipTrigger>
													<Button
														type="button"
														className="border-secondary rounded-l-none border bg-transparent px-2"
														variant="secondary"
														size={'sm'}
														onClick={() => {
															if (playerRef.current?.seekable) {
																const seekableEnd =
																	playerRef.current.seekable.end(0)
																// Generate a random time between 0 and the end of the video
																const randomTime = Math.floor(
																	Math.random() * seekableEnd,
																)
																playerRef.current.currentTime = randomTime
																playerRef.current.thumbnailTime = randomTime
															}
														}}
													>
														<Shuffle className="h-3 w-3" />
													</Button>
												</div>
												<TooltipContent side="bottom">
													<div className="text-xs">
														current thumbnail:
														<Image
															src={`https://image.mux.com/${videoResource.muxPlaybackId}/thumbnail.webp?time=${form.watch('fields.thumbnailTime')}`}
															className="aspect-video"
															width={192}
															height={108}
															alt="Thumbnail"
														/>
													</div>
												</TooltipContent>
											</Tooltip>
										)}
										<Tooltip delayDuration={0}>
											<TooltipTrigger asChild>
												<Button
													variant="outline"
													size="icon"
													className="h-6 w-6 flex-shrink-0"
													type="button"
													onClick={() => setShowDetachConfirmation(true)}
												>
													<Unlink className="h-3 w-3" />
												</Button>
											</TooltipTrigger>
											<TooltipContent side="bottom" className="px-1 py-0">
												<span className="text-xs">Detach video</span>
											</TooltipContent>
										</Tooltip>
										{/* Detach Confirmation Dialog */}
										<AlertDialog
											open={showDetachConfirmation}
											onOpenChange={setShowDetachConfirmation}
										>
											<AlertDialogContent>
												<AlertDialogHeader>
													<AlertDialogTitle>Detach Video</AlertDialogTitle>
													<AlertDialogDescription>
														Are you sure you want to detach this video from the
														content? This action will remove the video from this
														content but won't delete the video resource.
													</AlertDialogDescription>
												</AlertDialogHeader>
												<AlertDialogFooter>
													<AlertDialogCancel>Cancel</AlertDialogCancel>
													<AlertDialogAction onClick={handleDetachVideo}>
														Detach
													</AlertDialogAction>
												</AlertDialogFooter>
											</AlertDialogContent>
										</AlertDialog>
									</div>
								</div>
							) : (
								<div className="bg-muted/75 -mt-5 mb-[42px] flex aspect-video h-full w-full flex-col items-center justify-center gap-3 p-5 text-sm">
									{!failed && <Spinner className="h-5 w-5" />}
									<span>video is {videoResource?.state ?? videoUploadStatus}</span>
									{(failed || (waitingFor === 'video' && slow)) && (
										<VideoIsStuck
											state={videoResource?.state}
											onReplace={() => setReplacingVideo(true)}
										/>
									)}
								</div>
							)}
						</>
					)
				) : (
					<div className="-mt-7">
						<VideoUploader
							parentResourceId={resource.id}
							setVideoResourceId={handleUploaded}
						/>
						{!videoResource?.id && (
							<div className="flex items-baseline gap-3 border-b px-5 py-2">
								<FormLabel className="text-base font-semibold">
									{label}
								</FormLabel>
								{!required && (
									<FormDescription className="pb-0">
										Add a video for this content (optional).
									</FormDescription>
								)}
							</div>
						)}
					</div>
				)}
			</div>
		</TooltipProvider>
	)
}
