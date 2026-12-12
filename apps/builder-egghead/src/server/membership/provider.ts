import { StripePaymentAdapter } from '@coursebuilder/commerce/stripe-provider'

export async function membershipStripe() {
	const { stripeProvider } = await import('@/coursebuilder/stripe-provider')
	const adapter = stripeProvider.options.paymentsAdapter
	if (!(adapter instanceof StripePaymentAdapter)) throw new Error('Payments unavailable')
	return adapter.stripe
}
