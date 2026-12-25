/**
 * Which video an editor shows when its page's data arrives. An upload made here
 * wins until that data has caught up with it, because an older refresh can
 * arrive first and must not bring the previous video back.
 *
 * So a video replaced in another tab in the meantime shows only after a reload,
 * and until then a Save here can also write the older upload.
 */
export const nextVideo = (
	uploaded: string | null,
	incoming: string | undefined,
) => ({
	id: uploaded ?? incoming,
	/** The upload to go on remembering. */
	uploaded: uploaded === incoming ? null : uploaded,
})
