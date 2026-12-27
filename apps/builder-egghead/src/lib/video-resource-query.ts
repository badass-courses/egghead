'use server'

import { courseBuilderAdapter } from '@/db'
import { requireContentEditor } from '@/server/require-editor'

export async function getVideoResource(id: string | null | undefined) {
	await requireContentEditor()
	return courseBuilderAdapter.getVideoResource(id)
}
