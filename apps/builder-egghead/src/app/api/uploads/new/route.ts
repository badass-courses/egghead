import { NextRequest, NextResponse } from 'next/server'
import { inngest } from '@/inngest/inngest.server'
import { getUserAbilityForRequest } from '@/server/ability-for-request'
import {
	canUpdateContentRow,
	findContentRow,
} from '@/server/require-content-update'
import { newUploadedVideoId } from '@/server/video-parent-access'
import { z } from 'zod'

import { VIDEO_UPLOADED_EVENT } from '@coursebuilder/core/events/video'

// Zod schema for the request body
const UploadBodySchema = z.object({
	file: z.object({
		url: z.string().url(),
		name: z.string().optional(),
	}),
	metadata: z.object({
		parentResourceId: z.string(),
	}),
})

const corsHeaders = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export const OPTIONS = async () => {
	return NextResponse.json({}, { headers: corsHeaders })
}

export const POST = async (request: NextRequest) => {
	const { user, ability } = await getUserAbilityForRequest(request)

	if (!user || ability.cannot('create', 'Content')) {
		return NextResponse.json(
			{ error: 'Unauthorized' },
			{ status: 401, headers: corsHeaders },
		)
	}

	try {
		const body = await request.json()

		// Validate the request body
		const validatedBody = UploadBodySchema.parse(body)

		// `create Content` says only that the caller is an editor. The video is
		// attached to the parent they name, so they must be able to update that
		// row too. Refuse before the upload event creates any record.
		const parent = await findContentRow(validatedBody.metadata.parentResourceId)
		if (!parent || !canUpdateContentRow(ability, parent)) {
			return NextResponse.json(
				{ error: 'Forbidden' },
				{ status: 403, headers: corsHeaders },
			)
		}

		await inngest.send({
			name: VIDEO_UPLOADED_EVENT,
			data: {
				originalMediaUrl: validatedBody.file.url,
				// The handler uses fileName as the new row's id: mint it here, never
				// from the client (sec-20261214-041). The name stays as the title.
				fileName: newUploadedVideoId(validatedBody.file.name),
				title: validatedBody.file.name || 'untitled',
				parentResourceId: validatedBody.metadata.parentResourceId,
			},
			// The handler reads only user.id; the session user carries the email.
			user: { id: user.id },
		})

		return NextResponse.json({ success: true }, { headers: corsHeaders })
	} catch (error) {
		if (error instanceof z.ZodError) {
			return NextResponse.json(
				{ error: error.issues },
				{ status: 400, headers: corsHeaders },
			)
		}
		return NextResponse.json(
			{ error: 'Internal Server Error' },
			{ status: 500, headers: corsHeaders },
		)
	}
}
