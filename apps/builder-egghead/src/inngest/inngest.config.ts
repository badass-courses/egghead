import { imageResourceCreated } from '@/inngest/functions/cloudinary/image-resource-created'
import { inngest } from '@/inngest/inngest.server'

import { builderCoreFunctions } from './core-functions'
import { calendarSync } from './functions/calendar-sync'
import { muxCaptions } from './functions/mux-captions'
import { postEventPurchase } from './functions/post-event-purchase'
import {
	videoResourceAttached,
	videoResourceDetached,
} from './functions/video-resource-attached'
import { videoWebRefresh } from './functions/video-web-refresh'

export const inngestConfig = {
	client: inngest,
	functions: [
		// Without the package's caption step; muxCaptions replaces it.
		...builderCoreFunctions.map(({ config, trigger, handler }) =>
			inngest.createFunction(config, trigger, handler),
		),
		muxCaptions,
		imageResourceCreated,
		videoResourceAttached,
		videoResourceDetached,
		videoWebRefresh,
		calendarSync,
		postEventPurchase,
	],
}
