import 'server-only'

import { revalidateTag } from 'next/cache'
import { courseBuilderAdapter, db } from '@/db'
import { contentResource } from '@/db/schema'
import { NewPrompt, Prompt, PromptSchema } from '@/lib/prompts'
import { getServerAuthSession } from '@/server/auth'
import { subject } from '@casl/ability'
import { guid } from '@coursebuilder/utils/guid'
import slugify from '@sindresorhus/slugify'
import { and, eq, or, sql } from 'drizzle-orm'
import { v4 } from 'uuid'
import { z } from 'zod'

/**
 * Server-only. The edit form's server action lives in ./prompt-actions, so
 * nothing here gets a Next action id. Every export still checks the session,
 * because pages and routes call them directly.
 */

/** Prompts the signed-in user may read; empty when signed out. */
export async function getPrompts(): Promise<Prompt[]> {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user || ability.cannot('read', 'Content')) {
		return []
	}

	const prompts = await db.query.contentResource.findMany({
		where: eq(contentResource.type, 'prompt'),
	})

	const promptsParsed = z.array(PromptSchema).safeParse(prompts)
	if (!promptsParsed.success) {
		console.error('Error parsing prompts', JSON.stringify(promptsParsed))
		return []
	}

	return promptsParsed.data.filter((prompt) =>
		ability.can('read', subject('Content', prompt)),
	)
}

export async function createPrompt(input: NewPrompt) {
	const { session, ability } = await getServerAuthSession()
	const user = session?.user
	if (!user || !ability.can('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	const newPromptId = v4()

	await db.insert(contentResource).values({
		id: newPromptId,
		type: 'prompt',
		fields: {
			title: input.fields.title,
			state: 'draft',
			visibility: 'unlisted',
			slug: slugify(`${input.fields.title}~${guid()}`),
		},
		createdById: user.id,
	})

	const prompt = await findPrompt(newPromptId)

	revalidateTag('prompts', 'max')

	return prompt
}

export async function updatePrompt(input: Prompt) {
	const { session, ability } = await getServerAuthSession()
	const user = session?.user
	if (!user) {
		throw new Error('Unauthorized')
	}

	const currentPrompt = await findPrompt(input.id)

	if (!currentPrompt) {
		throw new Error(`Prompt with id ${input.id} not found.`)
	}

	// The type-level check passes for any contributor, whose manage rule is
	// conditional on createdById; check this row so they can't edit others'.
	if (!ability.can('update', subject('Content', currentPrompt))) {
		throw new Error('Unauthorized')
	}

	let promptSlug = input.fields.slug

	if (input.fields.title !== currentPrompt?.fields.title) {
		const splitSlug = currentPrompt?.fields.slug.split('~') || ['', guid()]
		promptSlug = `${slugify(input.fields.title)}~${splitSlug[1] || guid()}`
	}

	return courseBuilderAdapter.updateContentResourceFields({
		id: currentPrompt.id,
		fields: {
			...currentPrompt.fields,
			...input.fields,
			slug: promptSlug,
		},
	})
}

/** The prompt, if the signed-in user may read it; null otherwise. */
export async function getPrompt(slugOrId: string): Promise<Prompt | null> {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user) {
		return null
	}

	const prompt = await findPrompt(slugOrId)
	if (!prompt || ability.cannot('read', subject('Content', prompt))) {
		return null
	}

	return prompt
}

/** Unchecked lookup; callers above check the session first. */
async function findPrompt(slugOrId: string): Promise<Prompt | null> {
	const prompt = await db.query.contentResource.findFirst({
		where: and(
			eq(contentResource.type, 'prompt'),
			or(
				eq(
					sql`JSON_EXTRACT (${contentResource.fields}, "$.slug")`,
					`${slugOrId}`,
				),
				eq(contentResource.id, slugOrId),
			),
		),
	})

	const parsed = PromptSchema.safeParse(prompt)

	if (!parsed.success) {
		console.error('Error parsing prompt', prompt)
		return null
	}

	return parsed.data
}
