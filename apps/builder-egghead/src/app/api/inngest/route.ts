import { inngestConfig } from '@/inngest/inngest.config'
import { withSkill } from '@/server/with-skill'
import { isLiveDeployment, jobAddress } from '@egghead/core/job-registration'
import { serve } from 'inngest/next'
import { NextRequest } from 'next/server'

export const maxDuration = 300

const inngest = serve(inngestConfig)

export const GET = withSkill(inngest.GET)
export const POST = withSkill(inngest.POST)
// The SDK registers the jobs at the address of the request it gets. On live that is
// a new one for our one address, with nothing from the incoming request. Elsewhere
// it gets the incoming one untouched: Next hands over a Proxy, which can't be copied
// into a new request.
export const PUT = withSkill((request) =>
	inngest.PUT(
		isLiveDeployment()
			? new NextRequest(jobAddress('builder'), { method: 'PUT' })
			: request,
		undefined,
	),
)
