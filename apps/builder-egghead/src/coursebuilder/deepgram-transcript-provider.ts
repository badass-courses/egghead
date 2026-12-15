// The plain signer module, not the `server-only` path: the backfill script
// loads this file outside Next.
import { signedTranscriptionCallbackUrl } from './transcription-callback-signing'

import DeepgramProvider from '@coursebuilder/core/providers/deepgram'

/**
 * The builder's Deepgram provider. The app (`transcript-provider.ts`) and the
 * captions backfill script both build it here, so they order transcripts the
 * same way: the same model and options, a callback to the builder's
 * `webhook/deepgram`, and every callback URL signed (sec-20261214-049).
 */
export function deepgramTranscriptProvider(options: {
	apiKey: string
	coursebuilderUrl: string
	getCallbackSecret: () => string | undefined
}) {
	return DeepgramProvider({
		apiKey: options.apiKey,
		callbackUrl: `${options.coursebuilderUrl}/api/coursebuilder/webhook/deepgram`,
		getCallbackUrl: signedTranscriptionCallbackUrl(options.getCallbackSecret),
	})
}
