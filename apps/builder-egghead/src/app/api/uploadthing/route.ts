import { NextRequest, NextResponse } from 'next/server'
import {
	hasUploadThingToken,
	UPLOADTHING_NOT_CONFIGURED,
} from '@/server/uploadthing-env'
import { withSkill } from '@/server/with-skill'
import { ourFileRouter } from '@/uploadthing/core'
import { createRouteHandler } from 'uploadthing/next'

// Create route handler with proper error logging
const handlers = createRouteHandler({
	router: ourFileRouter,
})

// uploadthing 7 reads only UPLOADTHING_TOKEN. This route used to require the
// v6 names UPLOADTHING_SECRET and UPLOADTHING_APP_ID, so with only the token
// set (as in every environment) it refused every upload. Checked per request.
const missingUploadThingEnvResponse = () =>
	NextResponse.json({ error: UPLOADTHING_NOT_CONFIGURED }, { status: 500 })

// Wrap handlers with try/catch for better error reporting
const wrappedGET = async (req: NextRequest) => {
	if (!hasUploadThingToken()) {
		return missingUploadThingEnvResponse()
	}

	try {
		return await handlers.GET(req)
	} catch (error) {
		console.error('UploadThing GET error:', error)
		return NextResponse.json(
			{ error: 'Internal Server Error in upload handler' },
			{ status: 500 },
		)
	}
}

const wrappedPOST = async (req: NextRequest) => {
	if (!hasUploadThingToken()) {
		return missingUploadThingEnvResponse()
	}

	try {
		return await handlers.POST(req)
	} catch (error) {
		console.error('UploadThing POST error:', error)
		return NextResponse.json(
			{ error: 'Internal Server Error in upload handler' },
			{ status: 500 },
		)
	}
}

export const GET = withSkill(wrappedGET)
export const POST = withSkill(wrappedPOST)
