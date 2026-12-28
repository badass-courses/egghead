import { MockOpenAIProvider } from '@coursebuilder/core/providers/openai'

// The real provider streams its answers over the live-update service, which
// has shut down.
export const openaiProvider = MockOpenAIProvider
