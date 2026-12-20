'use client'

import * as React from 'react'
import { PostMetadataFormFields } from '@/app/(content)/posts/_components/edit-post-form-metadata'
import { MobileEditPostForm } from '@/app/(content)/posts/_components/edit-post-form-mobile'
import {
	onPostPublish,
	onPostSave,
} from '@/app/(content)/posts/[slug]/edit/actions'
import { ImageResourceUploader } from '@/components/image-uploader/image-resource-uploader'
import { env } from '@/env.mjs'
import { sendResourceChatMessage } from '@/lib/ai-chat-query'
import { Post, PostSchema } from '@/lib/posts'
import { EditPostSchema } from '@/lib/posts/schemas'
import { updatePost } from '@/lib/posts-query'
import { type EditorTag } from '@/lib/tags'
import { CompactInstructor } from '@/lib/users'
import { formResolver as zodResolver } from '@/utils/form-resolver'
import {
	CheckIcon,
	ImageIcon,
	ImagePlusIcon,
	ListOrderedIcon,
} from 'lucide-react'
import { useSession } from 'next-auth/react'
import { useTheme } from 'next-themes'
import { useForm, type UseFormReturn } from 'react-hook-form'
import { z } from 'zod'

import { VideoResource } from '@coursebuilder/core/schemas/video-resource'
import { EditResourcesForm } from '@coursebuilder/ui/resources-crud/edit-resources-form'

import PublishPostChecklist from './publish-post-checklist'
import { ResourceResourcesList } from './resource-resources-list'

export type EditPostFormProps = {
	post: Post
	videoResourceLoader: Promise<VideoResource | null>
	videoResourceId: string | null | undefined
	tagLoader: Promise<EditorTag[]>
	instructorLoader: Promise<CompactInstructor[]>
	latestLessonsLoader?: Promise<any[]>
	form: UseFormReturn<z.infer<typeof PostSchema>>
	children?: React.ReactNode
	availableWorkflows?: { value: string; label: string; default?: boolean }[]
	theme?: string
	isAdmin: boolean
}

export function EditPostForm({
	post,
	videoResourceLoader,
	videoResourceId,
	tagLoader,
	instructorLoader,
	latestLessonsLoader,
	isAdmin,
	onResourceEdit,
	courseContext,
}: Omit<EditPostFormProps, 'form'> & {
	onResourceEdit?: ({ itemId, item }: { itemId: string; item: any }) => void
	courseContext?: any
}) {
	const { theme } = useTheme()
	const session = useSession()
	const form = useForm<z.infer<typeof PostSchema>>({
		resolver: zodResolver(EditPostSchema),
		defaultValues: {
			...post,
			id: post.id,
			fields: {
				...post.fields,
				image: post.fields?.image ?? '',
				title: post.fields?.title,
				postType: post.fields?.postType || 'lesson',
				body: post.fields?.body,
				visibility: post.fields?.visibility || 'unlisted',
				access: post.fields?.access || 'pro',
				state: post.fields?.state || 'draft',
				description: post.fields?.description ?? '',
				github: post.fields?.github ?? '',
				gitpod: post.fields?.gitpod ?? '',
				ogImage: post.fields?.ogImage ?? '',
			},
		},
	})

	// Construct breadcrumb if courseContext is present
	const breadcrumb = courseContext
		? [
				{
					title: courseContext.fields?.title || '',
					href: `/posts/${courseContext.fields?.slug}/edit`,
				},
			]
		: []

	return (
		<EditResourcesForm
			resource={post}
			resourceSchema={PostSchema}
			getResourcePath={(slug) => `/${slug}`}
			updateResource={updatePost}
			form={form}
			availableWorkflows={[]}
			sendResourceChatMessage={sendResourceChatMessage}
			hostUrl={env.NEXT_PUBLIC_PARTY_KIT_URL}
			user={session?.data?.user}
			onSave={onPostSave}
			onPublish={onPostPublish}
			theme={theme}
			tools={[
				{
					id: 'resources',
					icon: () => (
						<ListOrderedIcon
							strokeWidth={1.5}
							size={24}
							width={18}
							height={18}
						/>
					),
					toolComponent: (
						<div className="h-(--pane-layout-height) overflow-y-auto py-5">
							{courseContext ? (
								<>
									<ResourceResourcesList
										resource={courseContext}
										latestLessonsLoader={latestLessonsLoader}
										onItemEdit={onResourceEdit}
									/>
									{post?.resources?.length && post?.resources?.length > 0 && (
										<div className="ml-5 mt-4">
											<h3 className="text-lg font-bold">{post.fields.title}</h3>
											<ResourceResourcesList
												resource={post}
												latestLessonsLoader={latestLessonsLoader}
											/>
										</div>
									)}
								</>
							) : (
								<ResourceResourcesList
									resource={post}
									latestLessonsLoader={latestLessonsLoader}
									onItemEdit={onResourceEdit}
								/>
							)}
						</div>
					),
				},
				{
					id: 'publish-checklist',
					label: 'Publish Checklist',
					icon: () => (
						<CheckIcon strokeWidth={1.5} size={24} width={18} height={18} />
					),
					toolComponent: <PublishPostChecklist key={'post-checklist'} />,
				},
				{ id: 'assistant' },
				...(isAdmin
					? [
							{
								id: 'media',
								icon: () => (
									<ImagePlusIcon
										strokeWidth={1.5}
										size={24}
										width={18}
										height={18}
									/>
								),
								toolComponent: (
									<ImageResourceUploader
										key={'image-uploader'}
										belongsToResourceId={post.id}
										uploadDirectory={`posts`}
									/>
								),
							},
						]
					: []),
			]}
			breadcrumb={breadcrumb}
		>
			<PostMetadataFormFields
				form={form}
				videoResourceLoader={videoResourceLoader}
				videoResourceId={videoResourceId}
				tagLoader={tagLoader}
				instructorLoader={instructorLoader}
				post={post}
				isAdmin={isAdmin}
			/>
		</EditResourcesForm>
	)
}
