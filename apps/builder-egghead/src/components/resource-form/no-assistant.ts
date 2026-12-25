/**
 * Props the package's editor requires for its AI assistant. No editor offers
 * the assistant: its answers came over the live-update service, which has shut
 * down.
 */
export const noAssistant = {
	hostUrl: '',
	sendResourceChatMessage: async () => {},
}
