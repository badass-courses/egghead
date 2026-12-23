import { MEMBER_PATH } from '@egghead/core/membership-request'
import { handleMembershipRequest } from '@/server/membership/requests'
import { membershipDiscounts } from '@/server/membership/discounts'
import { membershipStripe } from '@/server/membership/provider'

export const runtime = 'nodejs'

export async function POST(request: Request) {
	return handleMembershipRequest(request, MEMBER_PATH, membershipStripe, process.env, membershipDiscounts)
}
