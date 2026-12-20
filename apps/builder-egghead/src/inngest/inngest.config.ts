import { imageResourceCreated } from '@/inngest/functions/cloudinary/image-resource-created'
import { inngest } from '@/inngest/inngest.server'
import { cbJobsOnly } from '@/lib/invites/invite-identity'

import { builderCoreFunctions } from './core-functions'
import { calendarSync } from './functions/calendar-sync'
import { instructorInviteCompleted } from './functions/instructor-invite-completed'
import { instructorInviteCreated } from './functions/instructor-invite-created'
import { muxCaptions } from './functions/mux-captions'
import { notifySlack } from './functions/notify-slack-for-post'
import { postEventPurchase } from './functions/post-event-purchase'
import {
	videoResourceAttached,
	videoResourceDetached,
} from './functions/video-resource-attached'

// serve() takes a synchronous snapshot. Load the old handlers only on a
// deployment that still serves them, preserving its IDs and registration order.
const [postSync, videoMirror, bulkSync] = cbJobsOnly()
	? []
	: await Promise.all([
			import('./functions/sync-post-to-egghead'),
			import('./functions/video-resource-created'),
			import('./functions/sync-posts-to-egghead-lessons'),
		])

export const inngestConfig = {
	client: inngest,
	functions: [
		// Without the package's caption step; muxCaptions replaces it.
		...builderCoreFunctions.map(({ config, trigger, handler }) =>
			inngest.createFunction(config, trigger, handler),
		),
		muxCaptions,
		imageResourceCreated,
		...(postSync ? [postSync.syncPostToEgghead] : []),
		notifySlack,
		...(videoMirror && bulkSync
			? [videoMirror.syncVideoResourceData, bulkSync.syncPostsToEggheadLessons]
			: []),
		instructorInviteCreated,
		instructorInviteCompleted,
		videoResourceAttached,
		videoResourceDetached,
		calendarSync,
		postEventPurchase,
	],
}
