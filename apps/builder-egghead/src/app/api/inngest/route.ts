import { inngestConfig } from '@/inngest/inngest.config'
import { withSkill } from '@/server/with-skill'
import { registrationRequest } from '@egghead/core/job-registration'
import { serve } from 'inngest/next'
import { NextRequest } from 'next/server'

export const maxDuration = 300

const inngest = serve(inngestConfig)

export const GET = withSkill(inngest.GET)
export const POST = withSkill(inngest.POST)
// Registering the jobs always names our one address, whatever address was called.
export const PUT = withSkill((request) =>
	inngest.PUT(new NextRequest(registrationRequest('builder', request)), undefined),
)
