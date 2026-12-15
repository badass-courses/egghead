import type { NextRequest } from 'next/server'
import { env } from '@/env.mjs'
import { serveMuxCaptions } from '@/server/mux-captions'
import { withSkill } from '@/server/with-skill'

// Mux fetches captions here with no credentials; the signed URL is the only
// authorization (src/server/mux-captions.ts).
export const GET = withSkill((req: NextRequest) =>
	serveMuxCaptions(req.url, env.NEXTAUTH_SECRET),
)
