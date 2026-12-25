'use client'

import * as React from 'react'
import { useReducer } from 'react'
import {
	getInitialTreeState,
	tree,
	treeStateReducer,
} from '@/components/lesson-list/data/tree'
import Tree from '@/components/lesson-list/tree'
import { CreatePostForm } from '@/components/resources-crud/create-post-form'
import { SearchExistingLessons } from '@/components/resources-crud/search-existing-lessons'
import {
	addResourceToResource,
	createPost,
	removePostFromCoursePost,
} from '@/lib/posts-query'
import type { ContentResource } from '@coursebuilder/core/schemas'
import { Button, useToast } from '@coursebuilder/ui'

import { addResourceOnce, resourceFormReducer } from './resource-form'

export function ResourceResourcesList({
	resource,
	latestLessonsLoader,
	onItemEdit,
}: {
	resource: ContentResource
	latestLessonsLoader?: Promise<ContentResource[]>
	onItemEdit?: ({
		itemId,
		item,
	}: {
		itemId: string
		item: ContentResource
	}) => void
}) {
	const [formState, formDispatch] = useReducer(resourceFormReducer, null)
	const pendingAdds = React.useRef(new Set<string>())

	const initialData = [
		...(resource.resources
			? resource.resources.map((resourceItem) => {
					if (!resourceItem.resource) {
						throw new Error('resourceItem.resource is required')
					}

					// Log warning if resourceItem is missing required fields
					if (!resourceItem.resourceId || !resourceItem.resourceOfId) {
						console.warn(
							'Resource item might be missing required fields:',
							resourceItem,
						)
					}

					const resources: NonNullable<ContentResource['resources']> =
						resourceItem.resource.resources ?? []
					return {
						id: resourceItem.resource.id,
						label: resourceItem.resource.fields?.title,
						type: resourceItem.resource.type,
						children: resources.map((childResourceItem) => {
							if (!childResourceItem.resource) {
								throw new Error('childResourceItem.resource is required')
							}

							// Log warning if child resource item is missing required fields
							if (
								!childResourceItem.resourceId ||
								!childResourceItem.resourceOfId
							) {
								console.warn(
									'Child resource item might be missing required fields:',
									childResourceItem,
								)
							}

							return {
								id: childResourceItem.resource.id,
								label: childResourceItem.resource.fields?.title,
								type: childResourceItem.resource.type,
								children: [],
								itemData: {
									...childResourceItem,
									resource: childResourceItem.resource,
									resourceId: childResourceItem.resource.id,
									resourceOfId:
										childResourceItem.resourceOfId || resourceItem.resource.id,
								},
							}
						}),
						itemData: {
							...resourceItem,
							resource: resourceItem.resource,
							resourceId: resourceItem.resource.id,
							resourceOfId: resourceItem.resourceOfId || resource.id,
						},
					}
				})
			: []),
	]
	const [state, updateState] = useReducer(
		treeStateReducer,
		initialData,
		getInitialTreeState,
	)
	const { toast } = useToast()

	const handleResourceCreated = async (createdResource: ContentResource) => {
		// Updating the tree also submits a reorder. Wait for the server to
		// confirm the edge before scheduling that second write.
		if (tree.find(state.data, createdResource.id)) return
		const added = await addResourceOnce(
			pendingAdds.current,
			createdResource.id,
			() =>
				addResourceToResource({
					resource: { id: createdResource.id },
					parentResourceId: resource.id,
				}),
		)
		if (!added) return
		formDispatch({ type: 'added', source: formState })
		updateState({
			type: 'add-item',
			itemId: createdResource.id,
			item: {
				id: createdResource.id,
				label: createdResource.fields?.title,
				type: createdResource.type,
				children: [],
				itemData: {
					resource: createdResource,
					resourceId: createdResource.id,
					resourceOfId: resource.id,
					position: 0,
				},
			},
		})
	}

	return (
		<>
			<span className="px-5 text-lg font-bold">Resources</span>
			<Tree
				rootResource={resource as ContentResource}
				rootResourceId={resource.id}
				state={state}
				updateState={updateState}
				onItemDelete={async ({ itemId }: { itemId: string }) => {
					try {
						await removePostFromCoursePost({
							postId: itemId,
							resourceOfId: resource.id,
						})
					} catch (error) {
						console.error('Error removing lesson from playlist', error)
						toast({
							title: 'Error removing lesson from playlist',
							description: 'Please refresh the page and try again.',
							variant: 'destructive',
						})
					}
				}}
				onItemEdit={
					onItemEdit
						? async ({ itemId }: { itemId: string }) => {
								const item = tree.find(state.data, itemId)?.itemData?.resource
								if (item && onItemEdit) {
									onItemEdit({ itemId, item })
								}
							}
						: undefined
				}
			/>
			<div className="flex flex-col gap-1">
				{resource?.fields?.postType === 'course' && (
					<div className="flex gap-1 px-5">
						<Button
							onClick={() => formDispatch({ type: 'open', form: 'lesson' })}
							className="mt-2"
							variant="outline"
						>
							+ add a lesson
						</Button>
						<Button
							onClick={() =>
								formDispatch({ type: 'open', form: 'existing_lesson' })
							}
							className="mt-2"
							variant="outline"
						>
							+ add existing lesson
						</Button>
					</div>
				)}
				{formState?.activeForm === 'existing_lesson' && (
					<SearchExistingLessons
						onSelect={handleResourceCreated}
						onCancel={() => formDispatch({ type: 'cancel' })}
						existingResourceIds={state.data.flatMap((item) => [
							item.id,
							...item.children.map((child) => child.id),
						])}
						latestLessonsLoader={latestLessonsLoader}
					/>
				)}
				{formState?.activeForm === 'lesson' && (
					<div className="px-5">
						<CreatePostForm
							resourceType="post"
							onCreate={handleResourceCreated}
							createPost={createPost}
							restrictToPostType="lesson"
							onCancel={() => formDispatch({ type: 'cancel' })}
							createdNote="It may not have been added to this course, so check the course in another tab. If it isn't there, use “add existing lesson”."
						/>
					</div>
				)}
			</div>
		</>
	)
}
