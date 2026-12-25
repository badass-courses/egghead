import React from 'react'
import { api } from '@/trpc/react'

type ImageResource = {
	id: string
	url: string
	alt?: string | null | undefined
}

export const ImageResourceBrowser = () => {
	const { data: images = [] } = api.imageResources.getAll.useQuery()

	return (
		<div>
			<h3 className="inline-flex px-5 text-lg font-bold">Media Browser</h3>
			<div className="grid grid-cols-3 gap-1 px-5">
				{images.map((asset: ImageResource) => {
					return asset?.url ? (
						<div
							key={asset.id}
							className="flex aspect-square items-center justify-center overflow-hidden rounded border"
						>
							<img
								src={asset.url}
								alt={asset.id}
								onDragStart={(e) => {
									e.dataTransfer.setData(
										'text/plain',
										`![](${e.currentTarget.src})`,
									)
								}}
							/>
						</div>
					) : null
				})}
			</div>
		</div>
	)
}
