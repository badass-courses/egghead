import { getAllImageResources } from '@/lib/image-resource-query'
import { createTRPCRouter, editorProcedure } from '@/trpc/api/trpc'

export const imageResourceRouter = createTRPCRouter({
	getAll: editorProcedure.query(async () => {
		return getAllImageResources()
	}),
})
