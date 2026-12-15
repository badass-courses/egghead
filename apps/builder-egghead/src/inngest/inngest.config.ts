import { imageResourceCreated } from '@/inngest/functions/cloudinary/image-resource-created'
import { inngest } from '@/inngest/inngest.server'

import { builderCoreFunctions } from './core-functions'
import { calendarSync } from './functions/calendar-sync'
import { instructorInviteCompleted } from './functions/instructor-invite-completed'
import { instructorInviteCreated } from './functions/instructor-invite-created'
import { muxCaptions } from './functions/mux-captions'
import { notifySlack } from './functions/notify-slack-for-post'
import { postEventPurchase } from './functions/post-event-purchase'
import { syncPostToEgghead } from './functions/sync-post-to-egghead'
import { syncPostsToEggheadLessons } from './functions/sync-posts-to-egghead-lessons'
import {
	videoResourceAttached,
	videoResourceDetached,
} from './functions/video-resource-attached'
import { syncVideoResourceData } from './functions/video-resource-created'

export const inngestConfig = {
	client: inngest,
	functions: [
		// Without the package's caption step; muxCaptions replaces it.
		...builderCoreFunctions.map(({ config, trigger, handler }) =>
			inngest.createFunction(config, trigger, handler),
		),
		muxCaptions,
		imageResourceCreated,
		syncPostToEgghead,
		notifySlack,
		syncVideoResourceData,
		syncPostsToEggheadLessons,
		instructorInviteCreated,
		instructorInviteCompleted,
		videoResourceAttached,
		videoResourceDetached,
		calendarSync,
		postEventPurchase,
	],
}
