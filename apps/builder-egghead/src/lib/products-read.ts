import 'server-only'

import { db } from '@/db'
import { products } from '@/db/schema'
import { desc, eq } from 'drizzle-orm'
import { z } from 'zod'

import { productSchema } from '@coursebuilder/core/schemas'

export async function getProducts() {
	const productsData = await db.query.products.findMany({
		where: eq(products.status, 1),
		orderBy: desc(products.createdAt),
		with: {
			price: true,
			resources: {
				with: {
					resource: {
						with: {
							resources: true,
						},
					},
				},
			},
		},
	})

	const parsedProducts = z.array(productSchema).safeParse(productsData)
	if (!parsedProducts.success) {
		console.error(
			'Error parsing products',
			JSON.stringify(parsedProducts.error),
			JSON.stringify(productsData),
		)
		return []
	}
	return parsedProducts.data
}
