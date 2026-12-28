'use client'

import * as React from 'react'
import { NewPost, PostTypeSchema } from '@/lib/posts'
import { formResolver as zodResolver } from '@/utils/form-resolver'
import { useForm } from 'react-hook-form'
import { z } from 'zod'

import type { ContentResource } from '@coursebuilder/core/schemas'
import {
	Button,
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
	Input,
} from '@coursebuilder/ui'

import { CreateFailed } from './create-failed'
import { submitCreate, type CreateProblem } from './submit-create'

export function CreatePostForm({
	resourceType,
	onCreate,
	createPost,
	restrictToPostType,
	onCancel,
	createdNote,
}: {
	resourceType: string
	onCreate: (resource: ContentResource) => Promise<void>
	createPost: (values: NewPost) => Promise<ContentResource | null>
	restrictToPostType?: string
	onCancel?: () => void
	/** What to tell the author if the post was created but `onCreate` failed. */
	createdNote?: string
}) {
	const form = useForm<{ fields: { title: string; postType: z.infer<typeof PostTypeSchema> } }>({
		resolver: zodResolver(
			z.object({
				fields: z.object({
					title: z.string(),
					postType: PostTypeSchema,
				}),
			}),
		),
		defaultValues: {
			fields: {
				title: '',
				postType: PostTypeSchema.parse(restrictToPostType || 'lesson'),
			},
		},
	})

	// Read on every render, so the form tracks validity from the start. Read only
	// once dirty, a title pasted in one go left the button off.
	const { isDirty, isValid, isSubmitting } = form.formState
	const [problem, setProblem] = React.useState<CreateProblem | null>(null)
	const internalOnSubmit = async (values: {
		fields: { title: string; postType: z.infer<typeof PostTypeSchema> }
	}) => {
		setProblem(null)
		setProblem(
			await submitCreate({
				form,
				create: () =>
					createPost({
						title: values.fields.title,
						postType: PostTypeSchema.parse(values.fields.postType),
					}),
				handOver: onCreate,
			}),
		)
	}

	return (
		<Form {...form}>
			<form onSubmit={form.handleSubmit(internalOnSubmit)}>
				<div className="flex flex-col gap-4">
					<FormField
						control={form.control}
						name="fields.title"
						render={({ field }) => (
							<FormItem>
								<FormLabel>Title</FormLabel>
								<FormDescription>
									A title should summarize the {resourceType} and explain what
									it is about clearly.
								</FormDescription>
								<FormControl>
									<Input {...field} readOnly={isSubmitting} />
								</FormControl>
								<FormMessage />
							</FormItem>
						)}
					/>
					{!restrictToPostType && (
						<FormField
							control={form.control}
							name="fields.postType"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Post Type</FormLabel>
									<FormDescription>
										Select the type of content you are creating
									</FormDescription>
									<FormControl>
										<select
											{...field}
											className="border-input bg-background ring-offset-background placeholder:text-muted-foreground focus-visible:ring-ring focus-visible:outline-hidden flex h-10 w-full rounded-md border px-3 py-2 text-sm file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
										>
											<option value="lesson">Lesson</option>
										</select>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
					)}
					{problem && <CreateFailed problem={problem} created={createdNote} />}
				</div>
				<div className="mt-4 flex gap-2">
					{onCancel && (
						<Button type="button" variant="outline" onClick={onCancel}>
							Cancel
						</Button>
					)}
					<Button
						type="submit"
						variant="default"
						disabled={(isDirty && !isValid) || isSubmitting}
					>
						{isSubmitting ? 'Creating...' : `Create Draft ${resourceType}`}
					</Button>
				</div>
			</form>
		</Form>
	)
}
