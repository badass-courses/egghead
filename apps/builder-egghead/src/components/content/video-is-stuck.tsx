import { Button } from '@coursebuilder/ui'

/** Shown when an upload has failed, or had long enough to finish, and a way out. */
export function VideoIsStuck({
	state,
	onReplace,
}: {
	state: string | null | undefined
	onReplace: () => void
}) {
	return (
		<>
			<p className="text-center text-sm">
				{state === 'errored'
					? "This video couldn't be processed. Please upload it again."
					: state === 'deleted'
						? 'This video was deleted. Please upload it again.'
						: 'This is taking longer than usual. You can leave this page and come back, or upload the video again.'}
			</p>
			<Button variant="outline" size="sm" type="button" onClick={onReplace}>
				Replace Video
			</Button>
		</>
	)
}
