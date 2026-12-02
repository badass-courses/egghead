import { imageResourceCreated } from '@/inngest/functions/cloudinary/image-resource-created'
import { inngest } from '@/inngest/inngest.server'

import { courseBuilderCoreFunctions } from '@coursebuilder/server'
import { isSuppressedPaidIdentity } from '@/coursebuilder/erasure-suppression'

import { calendarSync } from './functions/calendar-sync'
import { instructorInviteCompleted } from './functions/instructor-invite-completed'
import { instructorInviteCreated } from './functions/instructor-invite-created'
import { notifySlack } from './functions/notify-slack-for-post'
import { postEventPurchase } from './functions/post-event-purchase'
import { postPurchaseEmail } from './functions/post-purchase-email'
import {
	assertErasureWorkflowIds,
	guardPaidOrder,
	matchesErasureWorkflowId,
	parkUnprovedWorkflow,
} from '@/coursebuilder/erasure-workflow'
import { syncPostToEgghead } from './functions/sync-post-to-egghead'
import { syncPostsToEggheadLessons } from './functions/sync-posts-to-egghead-lessons'
import {
	videoResourceAttached,
	videoResourceDetached,
} from './functions/video-resource-attached'
import { syncVideoResourceData } from './functions/video-resource-created'

const protectedInventory = assertErasureWorkflowIds(courseBuilderCoreFunctions)

export const inngestConfig = {
	client: inngest,
	functions: [
		...courseBuilderCoreFunctions
			.filter(
				({ config }) =>
					!matchesErasureWorkflowId(config.id, 'send-post-purchase-email'),
			)
			.map(({ config, trigger, handler }) =>
				inngest.createFunction(
					config,
					trigger,
					matchesErasureWorkflowId(
						config.id,
						'stripe-checkout-session-completed',
					) ||
						matchesErasureWorkflowId(
							config.id,
							'stripe-invoice-payment-succeeded',
						)
						? guardPaidOrder(handler, isSuppressedPaidIdentity)
						: protectedInventory
							? handler
							: parkUnprovedWorkflow,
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

// Check the actual registered functions too: only our purchase sender may
// retain this id, never the stock sender beside it.
assertErasureWorkflowIds(
	inngestConfig.functions.map((fn) => ({ config: { id: fn.id() } })),
)
