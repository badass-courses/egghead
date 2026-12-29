export const checklistItems = [
	{
		id: 'title',
		label: 'Title describes key takeaway',
		link: 'https://howtoegghead.com/instructor/style-guide/thinking-in-lessons/',
	},
	{
		id: 'description',
		label: 'Description summarizes the topics covered',
		link: 'https://howtoegghead.com/instructor/style-guide/thinking-in-lessons/',
	},
	{
		id: 'audio-quality',
		label: 'Audio quality is clear and free of background noise',
		link: 'https://egghead.io/courses/salvaging-recordings-with-screenflow-1402a37c',
	},
	{
		id: 'screen-setup',
		label: 'Fontsize is large and desktop free of distractions',
		link: 'https://howtoegghead.com/instructor/screencasting/screen-setup/',
	},
	{
		id: 'seo-description',
		label: 'SEO description includes keywords and API used',
	},
]

export const publishWarnings = checklistItems.map(({ label }) => label)
