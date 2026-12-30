import { inngest } from '@/inngest/inngest.server'
import { getServerAuthSession } from '@/server/auth'
import {
	canUploadVideoUnder,
	newUploadedVideoId,
} from '@/server/video-parent-access'
import { createUploadthing, type FileRouter } from 'uploadthing/next'
import { UploadThingError } from 'uploadthing/server'
import { z } from 'zod'

import { VIDEO_UPLOADED_EVENT } from '@coursebuilder/core/events/video'

const f = createUploadthing()

export const ourFileRouter = {
	videoUploader: f(
		{ video: { maxFileSize: '8GB', maxFileCount: 5 } },
		// The page waits for the id that onUploadComplete returns.
		{ awaitServerData: true },
	)
		.input(
			z.object({
				parentResourceId: z.string().optional(),
			}),
		)
		.middleware(async ({ req, input, files }) => {
			try {
				const { session, ability } = await getServerAuthSession()

				if (!session?.user) {
					console.error('UploadThing error: No user in session')
					throw new Error('Unauthorized - No user in session')
				}

				if (!ability.can('create', 'Content')) {
					console.error('UploadThing error: User lacks permission', {
						userId: session.user.id,
					})
					throw new Error('Unauthorized - Insufficient permissions')
				}

				// The upload handler replaces the parent's video, so the caller must
				// be able to update the stored parent (sec-20261214-041).
				if (
					input?.parentResourceId &&
					!(await canUploadVideoUnder(ability, input.parentResourceId))
				) {
					throw new Error('Unauthorized - cannot update the parent resource')
				}

				// A parent has one video, so several would replace each other.
				if (input?.parentResourceId && files.length > 1) {
					throw new UploadThingError({
						code: 'TOO_MANY_FILES',
						message: 'Upload one video at a time here.',
					})
				}

				console.log('UploadThing middleware: User authorized', {
					userId: session.user.id,
					parentResourceId: input?.parentResourceId,
				})

				return {
					user: session.user,
					userId: session.user.id,
					...(input?.parentResourceId && {
						parentResourceId: input.parentResourceId,
					}),
				}
			} catch (error) {
				console.error('UploadThing middleware error:', error)
				throw error
			}
		})
		.onUploadComplete(async (opts) => {
			try {
				console.log('Upload complete for userId:', opts.metadata.userId)
				console.log('File details:', {
					url: opts.file.url,
					name: opts.file.name,
					size: opts.file.size,
					key: opts.file.key,
				})

				// The handler uses resourceId as the new row's id: mint it here,
				// never from the client's file name. The name stays as the title.
				const videoResourceId = newUploadedVideoId(opts.file.name)

				await inngest.send({
					name: VIDEO_UPLOADED_EVENT,
					data: {
						originalMediaUrl: opts.file.url,
						resourceId: videoResourceId,
						fileName: videoResourceId,
						title: opts.file.name || 'untitled',
						parentResourceId: opts.metadata.parentResourceId,
						fileKey: opts.file.key,
					},
					// The handler (@coursebuilder/video-processing video-uploaded) reads
					// only user.id. Send just that: the session user carries the email.
					user: { id: opts.metadata.userId },
				})

				console.log('Successfully sent event to Inngest')

				// UploadThing hands this to the page, which waits for that row.
				return { videoResourceId }
			} catch (error) {
				console.error('Error in onUploadComplete:', error)
				// Don't throw here to prevent the client from receiving an error
				// after the upload is already complete. No id tells the page that
				// nothing will come of this upload.
				return { videoResourceId: null }
			}
		}),
} satisfies FileRouter

export type OurFileRouter = typeof ourFileRouter
