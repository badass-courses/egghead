import * as React from 'react'
import Link from 'next/link'
import Spinner from '@/components/spinner'
import { Edit, RefreshCcw } from 'lucide-react'
import ReactMarkdown from 'react-markdown'

import {
	Button,
	Dialog,
	DialogClose,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from '@coursebuilder/ui'

export function TranscriptDialog({
	transcript,
	isProcessing,
	slow,
	onReprocess,
	videoResourceId,
}: {
	transcript?: string | null
	isProcessing: boolean
	slow: boolean
	onReprocess: () => Promise<void>
	videoResourceId: string
}) {
	return (
		<Dialog>
			<DialogTrigger asChild>
				<Button variant="outline" size={'sm'} type="button">
					View Transcript
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-h-[80vh]">
				<DialogHeader className="flex items-baseline justify-between">
					<DialogTitle>Transcript</DialogTitle>
				</DialogHeader>
				<div className="max-h-[60vh] overflow-auto">
					{isProcessing && !slow ? (
						<div className="flex flex-col items-center justify-center gap-2 py-8">
							<Spinner className="h-4 w-4" />
							<span className="text-sm">Processing transcript...</span>
						</div>
					) : (
						<>
							{isProcessing && <TranscriptIsSlow transcript={transcript} />}
							<ReactMarkdown className="prose prose-sm dark:prose-invert relative mt-3 max-w-none overflow-hidden pr-3">
								{transcript}
							</ReactMarkdown>
						</>
					)}
				</div>
				<DialogFooter className="flex items-center">
					<Button asChild variant="outline" className="gap-2">
						<Link href={`/videos/${videoResourceId}`}>
							<Edit className="w-3" /> Edit Transcript
						</Link>
					</Button>
					<Button
						variant="secondary"
						type="button"
						className="gap-2 [&_svg]:opacity-40"
						onClick={onReprocess}
						disabled={isProcessing && !slow}
						title="Reprocess"
					>
						<RefreshCcw className="w-3" /> Reprocess Transcript
					</Button>
					<DialogClose asChild>
						<Button type="button">Close</Button>
					</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

/** Reprocessing often gives the same words again, which looks like no change. */
export function TranscriptIsSlow({
	transcript,
}: {
	transcript?: string | null
}) {
	return (
		<p className="text-muted-foreground text-sm">
			{transcript
				? 'Nothing has changed yet. The new transcript may be the same as this one.'
				: 'This is taking longer than usual. If the transcript never appears, reprocess it.'}
		</p>
	)
}
