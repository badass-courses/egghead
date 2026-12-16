import { deepgramTranscriptProvider } from '@/coursebuilder/deepgram-transcript-provider'
import { env } from '@/env.mjs'

// Signs each callback URL (video id + expiry); the webhook refuses unsigned,
// forged or expired callbacks (sec-20261214-049).
export const transcriptProvider = deepgramTranscriptProvider({
	apiKey: env.DEEPGRAM_API_KEY,
	coursebuilderUrl: env.COURSEBUILDER_URL,
	getCallbackSecret: () => env.NEXTAUTH_SECRET,
})
