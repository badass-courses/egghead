import {
	GET as cbGet,
	POST as cbPost,
} from '@/coursebuilder/course-builder-config'
import { verifyTranscriptionCallbacks } from '@/coursebuilder/transcription-callback-guard'
import { env } from '@/env.mjs'
import { withSkill } from '@/server/with-skill'

// Transcription callbacks must carry a valid signature, checked before
// CourseBuilder's handler runs; every other request passes through
// (sec-20261214-049).
export const POST = withSkill(
	verifyTranscriptionCallbacks(cbPost, () => env.NEXTAUTH_SECRET),
)
export const GET = withSkill(cbGet)
