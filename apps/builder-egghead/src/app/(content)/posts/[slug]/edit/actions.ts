'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { redirect } from 'next/navigation'
import { courseBuilderAdapter } from '@/db'
import { inngest } from '@/inngest/inngest.server'
import type { PostAccess, PostAction, PostUpdate } from '@/lib/posts'
import { PostWriteRefusal } from '@/lib/posts-new-query'
import { updatePost } from '@/lib/posts/write'
import { getServerAuthSession } from '@/server/auth'
import { requireContentEditor } from '@/server/require-editor'

import { VIDEO_RESOURCE_CREATED_EVENT } from '@coursebuilder/core/events/video'
import { ContentResource } from '@coursebuilder/core/schemas'

export async function reprocessTranscript({
	videoResourceId,
}: {
	videoResourceId?: string | null
}) {
	// template for the url to download the mp4 file from mux
	// https://stream.mux.com/{PLAYBACK_ID}/{MP4_FILE_NAME}?download={FILE_NAME}
	const { session, ability } = await getServerAuthSession()

	if (!session || !ability.can('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	const videoResource =
		await courseBuilderAdapter.getVideoResource(videoResourceId)

	if (videoResource?.id) {
		await inngest.send({
			name: VIDEO_RESOURCE_CREATED_EVENT,
			data: {
				videoResourceId: videoResource.id,
				originalMediaUrl: `https://stream.mux.com/${videoResource.muxPlaybackId}/low.mp4?download=${videoResource.id}`,
			},
			user: session.user,
		})
	}
}

/**
 * updatePost for the editor. Production hides the text of a thrown error, so
 * a refusal the author can act on comes back as a value.
 *
 * The page sends its whole form. The access in it may be what was true when the
 * page was opened, so only `chosenAccess` counts: what the author picked.
 */
export async function savePost(
	input: PostUpdate,
	action?: PostAction,
	chosenAccess?: PostAccess,
) {
	await requireContentEditor()
	const { access: _shown, ...fields } = input.fields
	const update = {
		...input,
		fields: chosenAccess ? { ...fields, access: chosenAccess } : fields,
	}
	try {
		return { post: await updatePost(update, action) }
	} catch (error) {
		if (error instanceof PostWriteRefusal) return { refused: error.message }
		throw error
	}
}

export const onPostSave = async (resource: ContentResource) => {
	await requireContentEditor()
	const post = await courseBuilderAdapter.getContentResource(resource.id)
	revalidateTag('posts', 'max')
	revalidatePath(`/${post?.fields?.slug}`)
}

export const onPostPublish = async (resource: ContentResource) => {
	console.log('published')
}
