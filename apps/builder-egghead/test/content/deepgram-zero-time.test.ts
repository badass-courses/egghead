import {
	srtFromTranscriptResult,
	transcriptAsParagraphsWithTimestamps,
	wordLevelSrtFromTranscriptResult,
} from '@coursebuilder/core/providers/deepgram'
import { describe, expect, it } from 'vitest'

/**
 * Deepgram can put a video's first word at exactly 0 seconds. The installed
 * @coursebuilder/core 3.1.2 formatted that as "--:--:--", and Mux rejected
 * the whole SRT track. patches/@coursebuilder__core@3.1.2.patch fixes it.
 */

const TIME = /^(\d{2}):([0-5]\d):([0-5]\d),(\d{3})$/

const seconds = (time: string) => {
	const match = TIME.exec(time)
	if (!match) throw new Error(`Not an SRT time: ${time}`)
	const [, h, m, s, ms] = match.map(Number)
	return (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0) + (ms ?? 0) / 1000
}

/** A strict SRT reader: numbered cues, "start --> end" and non-empty text. */
function parseSrt(srt: string) {
	return srt
		.trim()
		.split(/\n\s*\n/)
		.map((block, index) => {
			const [number, timing, ...text] = block.trim().split('\n')
			expect(number, `cue ${index + 1} number`).toBe(String(index + 1))
			const [start, end, ...rest] = (timing ?? '').split(' --> ')
			expect(rest, `cue ${index + 1} timing`).toEqual([])
			const cue = {
				start: seconds(start ?? ''),
				end: seconds(end ?? ''),
				text: text.join('\n').trim(),
			}
			expect(cue.end).toBeGreaterThanOrEqual(cue.start)
			expect(cue.text).not.toBe('')
			return cue
		})
}

const word = (text: string, start: number, end: number) => ({
	word: text.toLowerCase(),
	punctuated_word: text,
	start,
	end,
	confidence: 0.99,
})

/** The shape the Deepgram callback and the backfill pass in. */
function results(words: ReturnType<typeof word>[]) {
	return {
		channels: [
			{
				alternatives: [
					{
						transcript: words.map((w) => w.punctuated_word).join(' '),
						words,
						paragraphs: {
							transcript: '',
							paragraphs: [
								{
									sentences: [
										{
											text: words.map((w) => w.punctuated_word).join(' '),
											start: words[0]?.start ?? 0,
											end: words.at(-1)?.end ?? 0,
										},
									],
									num_words: words.length,
									start: words[0]?.start ?? 0,
									end: words.at(-1)?.end ?? 0,
								},
							],
						},
					},
				],
			},
		],
	}
}

const fromZero = results([
	word('Hello', 0, 0.4),
	word('and', 0.4, 0.6),
	word('welcome', 0.6, 1.1),
	word('to', 1.1, 1.2),
	word('egghead.', 1.2, 1.9),
])

describe('Deepgram captions with a first word at 0 seconds', () => {
	it('gives the grouped SRT a valid first cue starting at 00:00:00,000', () => {
		const srt = srtFromTranscriptResult(fromZero)
		expect(srt).not.toContain('--:--:--')
		expect(srt.trim().split('\n')[1]).toBe('00:00:00,000 --> 00:00:01,200')
		// Upstream's grouping always puts the last word in its own cue; that is
		// unrelated to this fix.
		expect(parseSrt(srt)).toEqual([
			{ start: 0, end: 1.2, text: 'Hello and welcome to' },
			{ start: 1.2, end: 1.9, text: 'egghead.' },
		])
	})

	it('gives the word-level SRT a valid first cue too', () => {
		const srt = wordLevelSrtFromTranscriptResult(fromZero)
		expect(srt).not.toContain('--:--:--')
		const cues = parseSrt(srt)
		expect(cues).toHaveLength(5)
		expect(cues[0]).toEqual({ start: 0, end: 0.4, text: 'Hello' })
	})

	it('stamps the first paragraph [00:00]', () => {
		expect(transcriptAsParagraphsWithTimestamps(fromZero)).toBe(
			'[00:00] Hello and welcome to egghead.\n\n',
		)
	})

	it('still formats later starts as before', () => {
		const cues = parseSrt(
			srtFromTranscriptResult(results([word('Later', 2.25, 2.75), word('start.', 2.75, 3.5)])),
		)
		expect(cues[0]?.start).toBe(2.25)
	})
})
