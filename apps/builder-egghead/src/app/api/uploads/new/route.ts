import { NextRequest, NextResponse } from 'next/server'
import { inngest } from '@/inngest/inngest.server'
import { getUserAbilityForRequest } from '@/server/ability-for-request'
import {
	canUpdateContentRow,
	findContentRow,
} from '@/server/require-content-update'
import { createHash } from 'node:crypto'
import { headlessPublishingEnabled } from '@/lib/content/headless'
import { findStoredVideo, newUploadedVideoId } from '@/server/video-parent-access'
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

const PublishingUpload = UploadBodySchema.extend({
	idempotencyKey: z.string().min(1).max(200).optional(),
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
		const validatedBody: z.infer<typeof PublishingUpload> = headlessPublishingEnabled()
			? PublishingUpload.parse(body)
			: UploadBodySchema.parse(body)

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

		const key = validatedBody.idempotencyKey
		const id = key
			? 'video_' + createHash('sha256')
					.update(JSON.stringify([user.id, parent.id, key, validatedBody.file.url]))
					.digest('hex')
			: undefined
		const success = () => NextResponse.json(
			{ success: true, ...(id && { videoResourceId: id }) },
			{ headers: corsHeaders },
		)
		if (id && await findStoredVideo(id)) return success()

		// The handler uses resourceId as the new row's id: mint it here, never
		// from the client (sec-20261214-041). The name stays as the title.
		const resourceId = id ?? newUploadedVideoId(validatedBody.file.name)
		await inngest.send({
			...(id && { id }),
			name: VIDEO_UPLOADED_EVENT,
			data: {
				originalMediaUrl: validatedBody.file.url,
				resourceId,
				fileName: resourceId,
				title: validatedBody.file.name || 'untitled',
				parentResourceId: id ? parent.id : validatedBody.metadata.parentResourceId,
			},
			// The handler reads only user.id; the session user carries the email.
			user: { id: user.id },
		})

		return success()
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
