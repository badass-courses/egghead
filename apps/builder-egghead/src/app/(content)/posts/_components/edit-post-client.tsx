'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { postEditPath } from '@/lib/posts/edit-path'

import { EditPostForm } from './edit-post-form'

export function EditPostClient({
	post,
	videoResourceLoader,
	videoResourceId,
	tagLoader,
	instructorLoader,
	latestLessonsLoader,
	isAdmin,
	courseContext,
}: {
	post: any
	videoResourceLoader: any
	videoResourceId: string | null | undefined
	tagLoader: any
	instructorLoader: any
	latestLessonsLoader: any
	isAdmin: boolean
	courseContext?: any
}) {
	const router = useRouter()
	const handleResourceEdit = ({ itemId }: { itemId: string }) => {
		router.push(postEditPath((courseContext ?? post).id, itemId))
	}
	return (
		<EditPostForm
			key={post.id}
			post={post}
			videoResourceLoader={videoResourceLoader}
			videoResourceId={videoResourceId}
			tagLoader={tagLoader}
			instructorLoader={instructorLoader}
			latestLessonsLoader={latestLessonsLoader}
			isAdmin={isAdmin}
			onResourceEdit={handleResourceEdit}
			courseContext={courseContext}
		/>
	)
}
