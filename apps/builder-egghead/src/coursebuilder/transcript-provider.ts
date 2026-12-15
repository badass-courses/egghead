import { signedTranscriptionCallbackUrl } from '@/coursebuilder/transcription-callback-signature'
import { env } from '@/env.mjs'

import DeepgramProvider from '@coursebuilder/core/providers/deepgram'

export const transcriptProvider = DeepgramProvider({
	apiKey: env.DEEPGRAM_API_KEY,
	callbackUrl: `${env.COURSEBUILDER_URL}/api/coursebuilder/webhook/deepgram`,
	// Signs each callback URL (video id + expiry); the webhook refuses unsigned,
	// forged or expired callbacks (sec-20261214-049).
	getCallbackUrl: signedTranscriptionCallbackUrl(() => env.NEXTAUTH_SECRET),
})
