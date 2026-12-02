import { imageResourceCreated } from '@/inngest/functions/cloudinary/image-resource-created'
import { inngest } from '@/inngest/inngest.server'

import { courseBuilderCoreFunctions } from '@coursebuilder/server'

import { calendarSync } from './functions/calendar-sync'
import { instructorInviteCompleted } from './functions/instructor-invite-completed'
import { instructorInviteCreated } from './functions/instructor-invite-created'
import { notifySlack } from './functions/notify-slack-for-post'
import { postEventPurchase } from './functions/post-event-purchase'
import { postPurchaseEmail } from './functions/post-purchase-email'
import { guardMissingKeyCreation } from '@/coursebuilder/erasure-workflow'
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
		...courseBuilderCoreFunctions
			.filter(({ config }) => config.id !== 'send-post-purchase-email')
			.map(({ config, trigger, handler }) =>
				inngest.createFunction(
					config,
					trigger,
					config.id === 'stripe-checkout-session-completed' ||
						config.id === 'stripe-invoice-payment-succeeded'
						? guardMissingKeyCreation(handler)
						: handler,
				),
			),
		postPurchaseEmail,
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
