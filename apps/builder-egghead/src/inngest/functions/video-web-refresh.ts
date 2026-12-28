import { inngest } from '@/inngest/inngest.server'
import { refreshWebNow } from '@/lib/posts/refresh-web'

import {
	VIDEO_RESOURCE_CREATED_EVENT,
	VIDEO_TRANSCRIPT_READY_EVENT,
} from '@coursebuilder/core/events/video'

/**
 * An uploaded video is put on its lesson by a job, and its transcript comes later
 * still, so no save can tell egghead.io about them. A corrected transcript sends
 * the same event. A throw makes Inngest try again.
 */
export const videoWebRefresh = inngest.createFunction(
	{ id: 'video-web-refresh', name: 'Refresh a video’s lesson on egghead.io' },
	[
		{ event: VIDEO_RESOURCE_CREATED_EVENT },
		{ event: VIDEO_TRANSCRIPT_READY_EVENT },
	],
	async ({ event, step }) => {
		const { videoResourceId } = event.data
		if (!videoResourceId) return
		await step.run('refresh egghead.io', async () => {
			if ((await refreshWebNow([videoResourceId])).missed)
				throw new Error('egghead.io did not take the refresh')
		})
	},
)
