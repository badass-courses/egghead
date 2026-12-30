import { openaiProvider } from '@/coursebuilder/openai-provider'
import { stripeProvider } from '@/coursebuilder/stripe-provider'
import { transcriptProvider } from '@/coursebuilder/transcript-provider'
import { courseBuilderAdapter } from '@/db'
import { env } from '@/env.mjs'
import { inngest } from '@/inngest/inngest.server'
import { getSdkAuthConfig, getServerAuthSession } from '@/server/auth'

import { userSchema } from '@coursebuilder/core/schemas'
import NextCourseBuilder, {
	type NextCourseBuilderConfig,
} from '@coursebuilder/next'

import { callbackAdapter } from './callback-adapter'

export const courseBuilderConfig: NextCourseBuilderConfig = {
	baseUrl: env.COURSEBUILDER_URL,
	adapter: courseBuilderAdapter,
	inngest,
	providers: [
		transcriptProvider,
		openaiProvider,
		stripeProvider,
	],
	basePath: '/api/coursebuilder',
	getCurrentUser: async () => {
		const { session } = await getServerAuthSession()
		if (!session?.user) return null

		return userSchema.parse(session.user)
	},
	authConfig: getSdkAuthConfig(),
}

export const {
	handlers,
	coursebuilder,
} = NextCourseBuilder((request) => {
	const videoId = request?.nextUrl.searchParams.get('videoResourceId')
	if (!videoId || request?.nextUrl.pathname !== '/api/coursebuilder/webhook/deepgram')
		return courseBuilderConfig
	return {
		...courseBuilderConfig,
		adapter: callbackAdapter(courseBuilderAdapter, videoId),
	}
})
