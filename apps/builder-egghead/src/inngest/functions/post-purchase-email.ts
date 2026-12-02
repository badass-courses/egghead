import { isSuppressedRecipient } from '@/coursebuilder/erasure-suppression'
import { inngest } from '@/inngest/inngest.server'
import { NEW_PURCHASE_CREATED_EVENT } from '@coursebuilder/core/events/commerce'
import { sendServerEmail } from '@coursebuilder/email/send-server-email'
import {
	assertPaidOrderConfiguration,
	assertPaidOrderNotSentinel,
	parkPaidOrder,
	requirePaidOrderOrigin,
} from '@/coursebuilder/erasure-workflow'

/** Preserve the published id/event/steps. Paid mail is never completed as a
 * privacy/configuration skip: missing key retries, privacy refusal parks a
 * FAILED run for a reviewed decision/replay. Backfill remains intentionally
 * non-delivering, as in the installed SDK. No provider is added here.
 */

export const postPurchaseEmail = inngest.createFunction(
	{
		id: 'send-post-purchase-email',
		name: 'Send Post Purchase Email',
		idempotency: 'event.data.purchaseId',
	},
	{ event: NEW_PURCHASE_CREATED_EVENT },
	async (context) => {
		const { event, step, db, siteRootUrl, getAuthConfig } = context
		assertPaidOrderConfiguration(context)
		const purchase = await step.run('Load Purchase', () =>
			db.getPurchase(event.data.purchaseId),
		)
		if (!purchase?.userId) parkPaidOrder(context, 'missing_identity')
		if (purchase.fields?.backfill === true)
			return {
				status: 'skipped',
				reason: 'backfill_purchase',
				purchaseId: purchase.id,
			}
		requirePaidOrderOrigin(context)
		await assertPaidOrderNotSentinel(context, purchase.userId)
		const userId = purchase.userId
		const user = await step.run('Load User', async () => {
			const stored = await db.getUserById(userId)
			await assertPaidOrderNotSentinel(context, stored)
			return stored
		})
		if (!user) parkPaidOrder(context, 'missing_identity')
		return step.run('send customer email', async () => {
			const assertPermission = async () => {
				assertPaidOrderConfiguration(context)
				await assertPaidOrderNotSentinel(context, user)
				if (!user.email) parkPaidOrder(context, 'missing_identity')
				const suppressed = await isSuppressedRecipient(user.email)
				assertPaidOrderConfiguration(context)
				if (suppressed) parkPaidOrder(context, 'mail_tombstone')
			}
			await assertPermission()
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
				throw new Error('erasure_purchase_email_provider_missing')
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
				// Recheck after the SDK's token boundary. A late missing key retries;
				// a late tombstone parks. Neither can memoize a successful skip.
				await assertPermission()
				throw error
			}
			return { status: 'sent' }
		})
	},
)
