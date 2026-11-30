import { sendAnEmail as deliverEmail } from '@coursebuilder/utils/send-an-email'
import { isSuppressedRecipient } from './erasure-suppression'

/** Check inside each durable send step, not a cached, earlier Inngest step. */
export async function sendAnEmail<Props>(input: Parameters<typeof deliverEmail<Props>>[0]) {
	if (await isSuppressedRecipient(input.To)) return { status: 'erased' }
	return deliverEmail(input)
}
