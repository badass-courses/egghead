'use server'

import 'server-only'

// Import the playlist operations from the new module
import {
	addEggheadLessonToPlaylist,
	addResourceToResource,
	removeEggheadLessonFromPlaylist,
	removePostFromCoursePost,
	removeSection,
	updateResourcePosition,
	updateResourcePositions,
} from './posts/playlists'
// The readers are server-only (./posts/read); only searchLessons, which the
// lesson picker calls and which checks its caller, stays an action here.
import { searchLessons } from './posts/read'
// Import the write operations from the new module
import {
	addTagToPost,
	createPost,
	deletePost,
	removeTagFromPost,
	setPrimaryTagToPost,
	updatePost,
	updatePostInstructor,
} from './posts/write'

// Re-export them to maintain backwards compatibility
export {
	// Read operations
	searchLessons,

	// Write operations
	createPost,
	updatePost,
	deletePost,
	addTagToPost,
	setPrimaryTagToPost,
	removeTagFromPost,
	updatePostInstructor,

	// Playlist operations
	addEggheadLessonToPlaylist,
	removePostFromCoursePost,
	removeEggheadLessonFromPlaylist,
	addResourceToResource,
	updateResourcePosition,
	updateResourcePositions,
	removeSection,
}

// All function implementations have been moved to their respective modules
// in /src/lib/posts/read.ts, /src/lib/posts/write.ts, and /src/lib/posts/playlists.ts.
// The unguarded writers live in /src/lib/posts/write-internal.ts (server-only)
// and are deliberately not re-exported from this 'use server' barrel.
