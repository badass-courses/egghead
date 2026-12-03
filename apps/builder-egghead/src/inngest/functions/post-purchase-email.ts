import { isPurchaseEmailSuppressed } from '@/coursebuilder/erasure-suppression'
import { inngest } from '@/inngest/inngest.server'
import { createPurchaseEmailVerificationToken } from '@/db'
import { NEW_PURCHASE_CREATED_EVENT } from '@coursebuilder/core/events/commerce'
import { sendServerEmail } from '@coursebuilder/email/send-server-email'
import {
	assertPaidOrderConfiguration,
	assertPaidOrderNotSentinel,
	parkPaidOrder,
} from '@/coursebuilder/erasure-workflow'

/** Preserve the published id/event/steps. Missing key retries; an actual
 * erasure/sentinel refusal parks a FAILED run. Backfill, absent identities and
 * absent mail providers remain logged non-delivering outcomes. No provider or
 * Stripe-only origin requirement is added to this shared purchase-event path.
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
		if (!purchase?.userId) {
			console.info('purchase_email_skipped reason=missing_identity')
			return { status: 'skipped', reason: 'missing_identity' }
		}
		if (purchase.fields?.backfill === true)
			return {
				status: 'skipped',
				reason: 'backfill_purchase',
				purchaseId: purchase.id,
			}
		await assertPaidOrderNotSentinel(context, purchase.userId)
		const userId = purchase.userId
		const user = await step.run('Load User', async () => {
			const stored = await db.getUserById(userId)
			await assertPaidOrderNotSentinel(context, stored)
			return stored
		})
		if (!user?.email) {
			console.info('purchase_email_skipped reason=missing_identity')
			return { status: 'skipped', reason: 'missing_identity' }
		}
		return step.run('send customer email', async () => {
			const assertPermission = async () => {
				assertPaidOrderConfiguration(context)
				await assertPaidOrderNotSentinel(context, user)
				if (!user.email) parkPaidOrder(context, 'missing_identity')
				const suppressed = await isPurchaseEmailSuppressed(user.email)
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
			) {
				console.info('purchase_email_skipped reason=email_provider_missing')
				return { status: 'skipped', reason: 'email_provider_missing' }
			}
			try {
				await sendServerEmail({
					email: user.email ?? '',
					callbackUrl: `${siteRootUrl}/welcome?purchaseId=${purchase.id}`,
					baseUrl: siteRootUrl,
					authOptions,
					emailProvider,
					adapter: {
						...db,
						createVerificationToken: createPurchaseEmailVerificationToken,
					},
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
