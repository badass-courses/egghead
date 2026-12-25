import { Button } from '@coursebuilder/ui'

/** Shown when an upload has had long enough to finish, and a way out of it. */
export function VideoIsSlow({ onReplace }: { onReplace: () => void }) {
	return (
		<>
			<p className="text-center text-sm">
				This is taking longer than usual. You can leave this page and come back,
				or upload the video again.
			</p>
			<Button variant="outline" size="sm" type="button" onClick={onReplace}>
				Replace Video
			</Button>
		</>
	)
}
