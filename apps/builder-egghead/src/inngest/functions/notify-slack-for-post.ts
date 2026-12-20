import { inngest } from '@/inngest/inngest.server'
import { cbJobsOnly, slackAuthor } from '@/lib/invites/invite-identity'
import { NonRetriableError } from 'inngest'

import { POST_CREATED_EVENT } from '../events/post-created'

export const notifySlack = inngest.createFunction(
	{
		id: 'notify-slack',
		name: 'Notify Slack',
		...(cbJobsOnly() ? { idempotency: 'event.data.post.id' } : {}),
	},
	{ event: POST_CREATED_EVENT },
	async ({ event, step, notificationProvider }) => {
		const local = cbJobsOnly()
		if (local && process.env.EGGHEAD_BUILDER_POST_SLACK !== 'true')
			return { skipped: 'Slack paused' }

		const post = event.data.post
		if (!post || (local && (!post.id || !post.createdById)))
			throw new NonRetriableError('No post found')

		const instructor = local
			? await step.run('Get CB author', () => slackAuthor(post.createdById))
			: (
					await step.run('Get instructor', async () => {
						const { getEggheadUserProfile } = await import('@/lib/egghead')
						return await getEggheadUserProfile(post.createdById)
					})
				)?.instructor

		if (!instructor) return { skipped: 'no instructor Slack channel' }
		const author =
			'channel' in instructor
				? instructor
				: {
						channel: instructor.slack_group_id,
						name: instructor.full_name ?? '',
						image: instructor.avatar_url ?? '',
					}
		const channel = author.channel
		if (!channel) return { skipped: 'no instructor Slack channel' }

		await step.run('Notify slack', async () => {
			const result = await notificationProvider.sendNotification({
				channel,
				text: `New ${post.fields?.postType} created: ${post.fields?.title}`,
				attachments: [
					{
						author_name: author.name,
						author_icon: author.image,
						mrkdwn_in: ['text'],
						title: post.fields?.title ?? '',
						title_link: `${process.env.NEXT_PUBLIC_URL}/${post.fields?.slug}`,
						text: post.fields?.body ?? '',
						color: '#f17f08',
					},
				],
			})
			if (local && !result.ok) throw new Error('Slack notification failed')
		})
	},
)
