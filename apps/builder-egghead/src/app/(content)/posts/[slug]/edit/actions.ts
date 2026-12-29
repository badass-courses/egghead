'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { redirect } from 'next/navigation'
import { courseBuilderAdapter } from '@/db'
import { restartTranscript } from '@/lib/transcript-query'
import type { PostAccess, PostAction, PostUpdate } from '@/lib/posts'
import { PostWriteRefusal } from '@/lib/posts-new-query'
import { updatePost } from '@/lib/posts/write'
import { getServerAuthSession } from '@/server/auth'
import { requireContentEditor } from '@/server/require-editor'

import { ContentResource } from '@coursebuilder/core/schemas'

export async function reprocessTranscript({
	videoResourceId,
}: {
	videoResourceId?: string | null
}) {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user?.id || !videoResourceId) throw new Error('Unauthorized')
	await restartTranscript(ability, videoResourceId, session.user.id)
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
	try {
		return { post: await updatePost({ ...input, fields }, action, chosenAccess) }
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
