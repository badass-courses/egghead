/**
 * The editor's address for a post, or for one lesson inside a course. It uses
 * ids: a rename changes the slug, and a page left at the old slug is a 404.
 */
export function postEditPath(postId: string, lessonId?: string) {
	const lesson = lessonId ? `?resource=${encodeURIComponent(lessonId)}` : ''
	return `/posts/${encodeURIComponent(postId)}/edit${lesson}`
}
