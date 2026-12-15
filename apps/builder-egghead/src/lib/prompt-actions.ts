'use server'

import type { Prompt } from '@/lib/prompts'
import { updatePrompt as updatePromptForRow } from '@/lib/prompts-query'
import { getServerAuthSession } from '@/server/auth'

/**
 * The only prompt server action (edit-prompt-form). It refuses callers who
 * can't author content at all; updatePromptForRow then checks
 * ability.can('update', subject('Content', prompt)) on the stored row.
 */
export async function updatePrompt(input: Prompt) {
	const { session, ability } = await getServerAuthSession()
	if (!session?.user || ability.cannot('create', 'Content')) {
		throw new Error('Unauthorized')
	}

	return updatePromptForRow(input)
}
