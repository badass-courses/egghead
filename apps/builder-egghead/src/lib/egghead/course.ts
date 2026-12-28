import 'server-only'

import { eggheadPgQuery } from '@/db/eggheadPostgres'
import { EggheadApiError } from '@/errors/egghead-api-error'
// Import these functions here to avoid circular dependencies
import { getPost } from '@/lib/posts/read'
import { getServerAuthSession } from '@/server/auth'
import slugify from '@sindresorhus/slugify'

import { getEggheadToken, getEggheadUserProfile } from './auth'
import {
	EGGHEAD_API_V1_BASE_URL,
	EggheadDbCourseSchema,
	EggheadPublicationRow,
} from './types'

/**
 * Type constants for Egghead courses
 */
const EGGHEAD_INITIAL_COURSE_STATE = 'new'

/**
 * Creates a new course in the Egghead API
 * @param input - The course creation input
 * @returns The created Egghead course
 */
export async function createEggheadCourse(input: {
	title: string
	guid: string
	ownerId: number
}) {
	const { title, guid, ownerId } = input

	const columns = [
		'title',
		'owner_id',
		'slug',
		'guid',
		'shared_id',
		'state',
		'visibility_state',
		'access_state',
		'created_at',
		'updated_at',
	]

	const slug = slugify(title) + `~${guid}`

	const values = [
		title,
		ownerId,
		slug,
		guid,
		guid,
		EGGHEAD_INITIAL_COURSE_STATE,
		'hidden',
		'pro', // as the form shows it: a save only sends what somebody chose
		new Date(), // created_at
		new Date(), // updated_at
	]

	const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ')

	const query = `
		INSERT INTO playlists (${columns.join(', ')})
		VALUES (${placeholders})
		RETURNING id
	`

	const eggheadCourseResult = await eggheadPgQuery(query, values)

	const eggheadCourse = EggheadDbCourseSchema.safeParse(
		eggheadCourseResult.rows[0],
	)

	if (!eggheadCourse.success) {
		throw new Error('Failed to create course in egghead', {
			cause: eggheadCourse.error.flatten().fieldErrors,
		})
	}

	return eggheadCourse.data
}

/**
 * Ends a course whose post is being deleted: `retired` if it was published,
 * `removed` if it wasn't, because anyone can open a `retired` course. A course
 * that is already `removed` stays so, whatever its publish date. Either way it
 * leaves the course lists. `updateEggheadPlaylist` has the same rule for an
 * archive.
 */
export async function endEggheadPlaylist(eggheadPlaylistId: number) {
	return eggheadPgQuery(
		`UPDATE playlists SET
			state = CASE
				WHEN state = 'removed' THEN 'removed'
				WHEN published_at IS NULL AND state IN ('new', 'approved') THEN 'removed'
				ELSE 'retired'
			END,
			visibility_state = 'hidden',
			updated_at = NOW()
		WHERE id = $1`,
		[eggheadPlaylistId],
	)
}

/**
 * Updates an existing playlist in the Egghead API
 * @param input - The playlist update input. A `retired` state removes the
 * course instead if it isn't published, by the rule in `endEggheadPlaylist`.
 */
export async function updateEggheadPlaylist(input: {
	eggheadPlaylistId: number
	title: string
	slug: string
	guid: string
	state: string
	visibilityState: string
	/** Left out, Rails keeps what it has. */
	accessState?: string
	body?: string
}) {
	const {
		eggheadPlaylistId,
		state,
		visibilityState,
		accessState,
		title,
		slug,
		guid,
		body = '',
	} = input
	await eggheadPgQuery(
		`UPDATE playlists SET
			state = CASE
				WHEN $1 <> 'retired' THEN $1
				WHEN state = 'removed' THEN 'removed'
				WHEN published_at IS NULL AND state IN ('new', 'approved') THEN 'removed'
				ELSE 'retired'
			END,
			updated_at = NOW(),
			visibility_state = $2,
			title = $3,
			slug = $4,
			guid = $5,
			summary = $6,
			access_state = COALESCE($8, access_state)
		WHERE id = $7`,
		[
			state,
			visibilityState,
			title,
			slug,
			guid,
			body,
			eggheadPlaylistId,
			accessState ?? null,
		],
	)
}

/**
 * Sets the published_at timestamp for a playlist
 * @param eggheadPlaylistId - The Egghead playlist ID
 * @param publishedAt - The published timestamp
 */
export async function setPlaylistPublishedAt(
	eggheadPlaylistId: number,
	publishedAt: string,
) {
	return eggheadPgQuery(
		`UPDATE playlists SET published_at = $1 WHERE id = $2`,
		[publishedAt, eggheadPlaylistId],
	)
}

/**
 * Clears the published_at timestamp for a playlist
 * @param eggheadPlaylistId - The Egghead playlist ID
 */
export async function clearPlaylistPublishedAt(eggheadPlaylistId: number) {
	return eggheadPgQuery(
		`UPDATE playlists SET published_at = NULL WHERE id = $1`,
		[eggheadPlaylistId],
	)
}

/**
 * Syncs an Egghead course instructor with a given instructor ID
 * @param postId - The post ID to update
 * @param userId - The user ID of the instructor
 */
export async function syncEggheadCourseInstructor(
	postId: string,
	userId: string,
) {
	const { ability, session } = await getServerAuthSession()

	if (!session?.user?.id || ability.cannot('manage', 'all')) {
		throw new Error('Unauthorized')
	}
	const eggheadToken = await getEggheadToken(session.user.id)

	const post = await getPost(postId)

	if (!post) {
		throw new Error(`Post with id ${postId} not found.`)
	}

	const eggheadUser = await getEggheadUserProfile(userId)

	if (!eggheadUser || !eggheadUser.instructor?.id) {
		throw new Error(`egghead instructor for user ${userId} not found.`)
	}

	if (post.fields.postType !== 'course' || !post.fields.eggheadPlaylistId) {
		throw new Error(
			`eggheadPlaylistId is required on ${post.id} to sync egghead instructor`,
		)
	}

	return await fetch(
		`${EGGHEAD_API_V1_BASE_URL}/playlists/${post.fields.eggheadPlaylistId}`,
		{
			method: 'PUT',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${eggheadToken}`,
				'User-Agent': 'authjs',
			},
			body: JSON.stringify({
				playlist: {
					instructor_id: eggheadUser.instructor.id,
				},
			}),
		},
	)
		.catch((e) => {
			throw new EggheadApiError(
				`Failed to sync egghead instructor for ${post.id}`,
			)
		})
		.then((res) => {
			return res.json()
		})
}

/**
 * Reads a playlist's publication date from the database, whatever its state.
 * The column holds UTC with no zone, which the driver would read as local time.
 * @param eggheadPlaylistId - The Egghead playlist ID
 */
export async function getEggheadPlaylist(eggheadPlaylistId: number) {
	const { rows } = await eggheadPgQuery(
		`SELECT id, published_at AT TIME ZONE 'UTC' AS published_at
		FROM playlists WHERE id = $1`,
		[eggheadPlaylistId],
	)

	if (!rows[0]) {
		throw new Error(`Playlist ${eggheadPlaylistId} not found`)
	}

	return EggheadPublicationRow.parse(rows[0])
}
