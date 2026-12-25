import 'server-only'

import { db } from '@/db'
import { contentResource } from '@/db/schema'
import { sql } from 'drizzle-orm'
import { z } from 'zod'

const ImageResourceSchema = z.object({
	id: z.string(),
	url: z.string(),
	alt: z.string().optional().nullable(),
})

export async function getAllImageResources() {
	const query = sql`
      SELECT    
        id as id,
        JSON_EXTRACT (${contentResource.fields}, "$.url") AS url,
        JSON_EXTRACT (${contentResource.fields}, "$.alt") AS alt
      FROM
        ${contentResource}
      WHERE
        type = 'imageResource'
      ORDER BY
        createdAt DESC
    `
	return db.execute(query).then((result) => {
		const parsed = z.array(ImageResourceSchema).safeParse(result.rows)
		return parsed.success ? parsed.data : []
	})
}
