import { isSuppressedRecipient } from '@/coursebuilder/erasure-suppression'
import { inngest } from '@/inngest/inngest.server'
import { NEW_PURCHASE_CREATED_EVENT } from '@coursebuilder/core/events/commerce'
import { sendServerEmail } from '@coursebuilder/email/send-server-email'
import { NonRetriableError } from 'inngest'

/** Same published workflow id/event/steps; the application owns the mail
 * permission decision before entering the SDK, whose token API cannot skip.
 * loaded -> backfill skip | missing identity -> terminal refusal |
 * send step -> suppression skip | provider success | provider failure.
 */
function skipPurchaseMail() {
	console.info('erasure_suppression: purchase_mail_skipped count=1')
	return { status: 'skipped', reason: 'erasure_suppression' } as const
}

export const postPurchaseEmail = inngest.createFunction(
	{
		id: 'send-post-purchase-email',
		name: 'Send Post Purchase Email',
		idempotency: 'event.data.purchaseId',
	},
	{ event: NEW_PURCHASE_CREATED_EVENT },
	async ({ event, step, db, siteRootUrl, getAuthConfig }) => {
		if (!process.env['EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY'])
			return step.run('send customer email', async () => skipPurchaseMail())
		const purchase = await step.run('Load Purchase', () =>
			db.getPurchase(event.data.purchaseId),
		)
		if (!purchase?.userId) throw new NonRetriableError('Purchase not found')
		if (purchase.fields?.backfill === true)
			return {
				status: 'skipped',
				reason: 'backfill_purchase',
				purchaseId: purchase.id,
			}
		const userId = purchase.userId
		const user = await step.run('Load User', () => db.getUserById(userId))
		if (!user) throw new NonRetriableError('User not found')
		return step.run('send customer email', async () => {
			const suppressed = async () =>
				!user.email || (await isSuppressedRecipient(user.email))
			if (await suppressed()) return skipPurchaseMail()
			// Preserve the installed provider inventory: middleware supplies no
			// generic mail provider and Auth.js currently has OAuth only. Never
			// register SMTP here just to make a purchase email work.
			const authOptions = getAuthConfig()
			const emailProvider = authOptions.providers.find(
				(provider) =>
					typeof provider !== 'function' && provider.type === 'email',
			)
			if (
				!emailProvider ||
				typeof emailProvider === 'function' ||
				emailProvider.type !== 'email'
			)
				return { status: 'skipped', reason: 'email_provider_unavailable' }
			try {
				await sendServerEmail({
					email: user.email ?? '',
					callbackUrl: `${siteRootUrl}/welcome?purchaseId=${purchase.id}`,
					baseUrl: siteRootUrl,
					authOptions,
					emailProvider,
					adapter: db,
					merchantChargeId: purchase.merchantChargeId,
					type: 'purchase',
				})
			} catch (error) {
				// A late tombstone or missing key must not turn a privacy refusal
				// into an Inngest retry loop. Other provider faults still propagate.
				if (await suppressed()) return skipPurchaseMail()
				throw error
			}
			return { status: 'sent' }
		})
	},
)
