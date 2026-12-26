import * as React from 'react'
import { useState } from 'react'
import { getUniqueFilename } from '@coursebuilder/utils/get-unique-filename'
import { UploadDropzone } from '@/utils/uploadthing'

/** How long the server may take to answer once the whole file is sent. */
const ANSWER_IS_LATE_MS = 60_000

export function VideoUploader({
	setVideoResourceId,
	parentResourceId,
}: {
	setVideoResourceId: (value: string) => void
	parentResourceId?: string
}) {
	const [uploadError, setUploadError] = useState<string | null>(null)
	const [isUploading, setIsUploading] = useState(false)
	const [isSent, setIsSent] = useState(false)
	const [answerIsLate, setAnswerIsLate] = useState(false)

	React.useEffect(() => {
		if (!isSent) return
		const timer = setTimeout(() => setAnswerIsLate(true), ANSWER_IS_LATE_MS)
		return () => clearTimeout(timer)
	}, [isSent])

	return (
		<div>
			{uploadError && (
				<div className="mb-4 rounded bg-red-100 p-3 text-red-800">
					<strong>Upload Error:</strong> {uploadError}
					<div className="mt-2">
						<button
							onClick={() => setUploadError(null)}
							className="text-red-600 underline hover:text-red-800"
						>
							Try Again
						</button>
					</div>
				</div>
			)}

			{!uploadError && (
				<>
					{isUploading && (
						<div className="mb-2 text-sm text-gray-600">
							Uploading video... This may take a moment.
						</div>
					)}
					{answerIsLate && (
						<p className="px-5 py-3 text-sm">
							This is taking longer than usual. Your file was sent, so reload
							this page in a few minutes before you upload it again.
						</p>
					)}
					<UploadDropzone
						input={{ parentResourceId }}
						endpoint="videoUploader"
						config={{
							mode: 'auto',
						}}
						content={
							// The server refuses more, because each one replaces the last.
							parentResourceId
								? { allowedContent: 'One video, up to 8GB' }
								: undefined
						}
						onBeforeUploadBegin={(files) => {
							setIsUploading(true)
							setIsSent(false)
							setAnswerIsLate(false)
							setUploadError(null)
							console.log(
								'Starting upload for files:',
								files.map((f) => ({
									name: f.name,
									size: f.size,
									type: f.type,
								})),
							)

							return files.map(
								(file) =>
									new File([file], getUniqueFilename(file.name), {
										type: file.type,
									}),
							)
						}}
						onUploadProgress={(progress) => setIsSent(progress === 100)}
						onClientUploadComplete={(response) => {
							setIsUploading(false)
							setIsSent(false)
							setAnswerIsLate(response.length === 0)
							for (const { name, serverData } of response) {
								// The server's answer. It can be missing, whatever the type says.
								if (!serverData) {
									setAnswerIsLate(true)
								} else if (serverData.videoResourceId) {
									setVideoResourceId(serverData.videoResourceId)
								} else {
									setUploadError(
										`${name} was sent, but processing could not start. Please upload it again.`,
									)
								}
							}
						}}
						className="[&_label]:text-primary hover:[&_label]:text-primary border-border"
						onUploadError={(error: Error) => {
							console.error('Upload error:', error)
							setIsUploading(false)
							setIsSent(false)
							setAnswerIsLate(false)

							// A missing or malformed server token (the route's own refusal, or
							// uploadthing's "Invalid token" / "Missing token").
							if (
								/Invalid token|Missing token|not configured/.test(
									error.message ?? '',
								)
							) {
								setUploadError(
									'UploadThing configuration error: the server is missing a valid UPLOADTHING_TOKEN.',
								)
							} else {
								setUploadError(error.message || 'Unknown upload error occurred')
							}
						}}
					/>
				</>
			)}
		</div>
	)
}
