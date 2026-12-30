import crypto from 'crypto'
import { guid } from '@coursebuilder/utils/guid'
import slugify from '@sindresorhus/slugify'

import { Post } from './types'

/** As stored, or as `getPost` returns it. */
type WithAddress = { id: string; fields?: Record<string, unknown> | null }

/** When a post first came out. The two older dates are from before `firstPublishedAt`. */
export function firstPublication(fields: Record<string, unknown>) {
	return fields.firstPublishedAt ?? fields.publishedAt ?? fields.published_at ?? null
}

/**
 * Published now, or at some time before. Not every post that is out has a date. Without
 * a state, egghead.io shows a post as published.
 */
export function wasPublic(fields: Record<string, unknown>) {
	if (firstPublication(fields) !== null) return true
	// Archiving keeps the first date, and writes an empty one for a draft.
	if (fields.state === 'archived') return fields.firstPublishedAt !== null
	return fields.state !== 'draft'
}

/**
 * The address a post has under this title. Spaces around a title don't change it.
 *
 * A new title changes the words and keeps the ending after the `~`. When that ending is
 * the post's id, egghead.io leads the old address to the new one (`renamed-post.ts` in
 * apps/web). It does so only for a post its lists may show. Nothing does that for an
 * unlisted or private post, or for any other ending, so there the address stays as it is
 * once the post has been published.
 *
 * `saved` is what this save changes. It can close the post, or open it.
 */
export function updatePostSlug(
	post: WithAddress,
	newTitle: string,
	saved: Record<string, unknown> = {},
): string {
	const fields = post.fields ?? {}
	const after: Record<string, unknown> = { ...fields, ...saved }
	const slug = typeof fields.slug === 'string' ? fields.slug : ''
	const title = typeof fields.title === 'string' ? fields.title : ''
	if (slug && newTitle.trim() === title.trim()) return slug
	const idEnding = /~([0-9a-z]{5})$/.exec(slug)?.[1]
	const marks = [after.visibility, after.visibilityState]
	const listed = marks.every((mark) => (mark ?? 'public') === 'public')
	const found = listed && post.id === `post_${idEnding}`
	if (slug && !found && wasPublic(fields)) return slug
	return `${slugify(newTitle)}~${idEnding || slug.split('~')[1] || guid()}`
}

type VersionFields = Pick<Post['fields'], 'title' | 'body' | 'description' | 'slug'>

/**
 * Generates a content hash for a post
 *
 * Creates a SHA-256 hash of the post's key content fields to track content changes
 *
 * @param post - The post object to generate a hash for
 * @returns A SHA-256 hash string representing the post's content
 */
export function generateContentHash(post: { fields: VersionFields }): string {
	const content = JSON.stringify({
		title: post.fields?.title || '',
		body: post.fields?.body || '',
		description: post.fields?.description || '',
		slug: post.fields?.slug || '',
		// Add any other fields that should be considered for content changes
	})
	return crypto.createHash('sha256').update(content).digest('hex')
}

/** Draft edits can change the text between entries in the version history. */
export function postVersion(post: { fields: VersionFields }) {
	return `version~${generateContentHash(post)}`
}
