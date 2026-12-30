import { NextRequest } from 'next/server'
import { expect, vi } from 'vitest'
import { z } from 'zod'

const message = z.object({ name: z.string(), data: z.record(z.string(), z.unknown()) })

// Use the registry served to Inngest. Replace the network ends of the two
// services, including Mux fetching the signed caption URL it was just given.
export async function numberedVideo() {
	const { inngestConfig } = await import('@/inngest/inngest.config')
	const { courseBuilderAdapter } = await import('@/db')
	const { transcriptProvider } = await import('@/coursebuilder/transcript-provider')
	const { POST } = await import('@/app/api/coursebuilder/[...nextCourseBuilder]/route')
	const { GET } = await import('@/app/api/mux/captions/route')
	const jobs = inngestConfig.functions.map((job) => ({
		id: z.string().parse(Reflect.get(job, 'config').id),
		trigger: Reflect.get(job, 'trigger'),
		handler: Reflect.get(job, 'handler'),
	}))
	const ids = jobs.map(({ id }) => id)
	expect(ids).not.toContain('egghead video resource created sync')
	expect(ids).not.toContain('sync-post-to-egghead')

	const sent: z.infer<typeof message>[] = []
	const captions: string[] = []
	const tracks = new Map<string, string>()
	const other = vi.mocked(fetch).getMockImplementation()
	if (!other) throw new Error('Upload fixture missing')
	let callback: URL | undefined
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		if (url.origin === 'https://api.deepgram.com' && url.pathname === '/v1/listen') {
			expect(callback).toBeUndefined()
			callback = new URL(z.string().parse(url.searchParams.get('callback')))
			return Response.json({ request_id: 'order' })
		}
		const asset = /^\/video\/v1\/assets\/([^/]+)(?:\/tracks(?:\/([^/]+))?)?$/.exec(url.pathname)
		if (url.origin !== 'https://api.mux.com' || !asset) return other(input, init)
		if (init?.method === 'POST') {
			const body = z.object({ name: z.string(), url: z.string() })
				.parse(JSON.parse(z.string().parse(init.body)))
			const srt = await GET(new NextRequest(body.url))
			expect(srt.status).toBe(200)
			captions.push(await srt.text())
			const id = 'track-' + captions.length
			tracks.set(id, body.name)
			return Response.json({ data: { id } })
		}
		if (asset[2]) {
			if (init?.method === 'DELETE') tracks.delete(asset[2])
			else if (init?.method === 'PATCH') tracks.set(asset[2], 'English')
			else throw new Error('Unexpected track operation')
			return new Response(null, { status: 204 })
		}
		return Response.json({ data: {
			id: asset[1], status: 'ready',
			tracks: [...tracks].map(([id, name]) => ({
				id, name, status: 'ready', type: 'text', text_type: 'subtitles', language_code: 'en',
			})),
		} })
	})

	return {
		sent,
		captions,
		async deliver(event: unknown) {
			const { name } = message.parse(event)
			const listeners = jobs.filter(({ trigger }) =>
				[trigger].flat().some((item) => item.event === name))
			expect(listeners.length, name).toBeGreaterThan(0)
			for (const { handler } of listeners) {
				await Reflect.apply(handler, undefined, [{
					event, db: courseBuilderAdapter, transcriptProvider, runId: 'run-' + captions.length,
					step: {
						run: (_name: string, work: () => unknown) => work(),
						sleep: async () => {},
						sendEvent: async (_name: string, next: unknown) => sent.push(message.parse(next)),
					},
					partyProvider: { broadcastMessage: async () => ({}) },
				}])
			}
		},
		async complete(results: unknown, videoResourceId: string) {
			if (!callback) throw new Error('No transcript ordered')
			expect(callback.searchParams.get('videoResourceId')).toBe(videoResourceId)
			const response = await POST(new NextRequest(callback, {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ results }),
			}))
			expect(response.status).toBe(200)
			callback = undefined
		},
	}
}
