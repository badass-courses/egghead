import * as React from 'react'
import { reprocessTranscript } from '@/app/(content)/posts/[slug]/edit/actions'
import { api } from '@/trpc/react'
import { videoFailed, videoWait, type Reprocess } from '@/utils/video-wait'

import { useToast } from '@coursebuilder/ui'

/**
 * A video in an editor, kept up to date until it and its transcript are done.
 * The transcript comes with the video, so replacing the video replaces both.
 */
export function useEditorVideo(videoResourceId: string | null | undefined) {
	const { toast } = useToast()
	const [reprocess, setReprocess] = React.useState<Reprocess | null>(null)
	const [openedAt, setOpenedAt] = React.useState(() => Date.now())
	React.useEffect(() => setOpenedAt(Date.now()), [videoResourceId])

	const { data, dataUpdatedAt, errorUpdatedAt } = api.videoResources.get.useQuery(
		{ videoResourceId },
		{
			enabled: Boolean(videoResourceId),
			refetchInterval: ({ state }) =>
				videoWait({
					videoResourceId,
					video: state.data,
					reprocess,
					openedAt,
					now: Date.now(),
				}).checkEvery,
		},
	)
	const { waitingFor, slow } = videoWait({
		videoResourceId,
		video: data,
		reprocess,
		openedAt,
		// Every answer moves this on, and so does every failure to get one, so the
		// page notices when a wait gets long.
		now: Math.max(dataUpdatedAt, errorUpdatedAt),
	})

	return {
		videoResource: data,
		waitingFor,
		slow,
		failed: videoFailed(data),
		reprocess: async () => {
			if (!videoResourceId) return
			setReprocess({
				videoResourceId,
				since: Date.now(),
				transcript: data?.transcript || null,
			})
			try {
				await reprocessTranscript({ videoResourceId })
			} catch (error) {
				console.error('Failed to reprocess transcript:', error)
				setReprocess(null)
				toast({
					title: 'The transcript could not be reprocessed',
					variant: 'destructive',
				})
			}
		},
	}
}
