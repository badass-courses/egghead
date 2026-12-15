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
// Import the read operations from the new module
import {
	countAllMinimalPosts,
	countAllMinimalPostsForUser,
	getAllMinimalPosts,
	getAllMinimalPostsForUser,
	getAllPostIds,
	getAllPosts,
	getAllPostsForUser,
	getCachedAllMinimalPosts,
	getCachedAllMinimalPostsForUser,
	getCachedAllPosts,
	getCachedAllPostsForUser,
	getCachedMinimalPosts,
	getCachedMinimalPostsForUser,
	getCachedPost,
	getCoursesForPost,
	getLatestLessonsForUser,
	getMinimalProductInfoWithoutUser,
	getPost,
	getPostTags,
	searchLessons,
} from './posts/read'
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
	getPost,
	getCachedPost,
	getAllPosts,
	getCachedAllPosts,
	getAllPostsForUser,
	getCachedAllPostsForUser,
	getAllMinimalPosts,
	getAllMinimalPostsForUser,
	getCachedAllMinimalPosts,
	getCachedAllMinimalPostsForUser,
	getCachedMinimalPosts,
	getCachedMinimalPostsForUser,
	getPostTags,
	getCoursesForPost,
	getAllPostIds,
	getLatestLessonsForUser,
	countAllMinimalPosts,
	countAllMinimalPostsForUser,

	// Write operations
	createPost,
	updatePost,
	deletePost,
	addTagToPost,
	setPrimaryTagToPost,
	removeTagFromPost,
	updatePostInstructor,
	getMinimalProductInfoWithoutUser,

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
