import 'server-only'

import { db } from '@/db'
import { tag as tagTable } from '@/db/schema'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { EggheadTagSchema, type Tag } from './tags'

const topics = z.array(EggheadTagSchema)

/** The topics, without the hidden ones. */
export async function getTopics(): Promise<Tag[]> {
	return topics.parse(
		await db.query.tag.findMany({
			where: and(eq(tagTable.type, 'topic'), isNull(tagTable.deletedAt)),
			orderBy: asc(tagTable.id),
		}),
	)
}
