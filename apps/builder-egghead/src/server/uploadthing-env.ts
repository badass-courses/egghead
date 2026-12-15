/**
 * uploadthing 7 reads one credential, `UPLOADTHING_TOKEN`: base64 JSON of
 * `{ apiKey, appId, regions }` (uploadthing/next `UTToken`). It reads no
 * `UPLOADTHING_SECRET` or `UPLOADTHING_APP_ID`; those are v6 names.
 *
 * True when the token is present and has that shape. Read per call, so a
 * fixed env takes effect without a rebuild.
 */
export function hasUploadThingToken(
	token: string | undefined = process.env.UPLOADTHING_TOKEN,
): boolean {
	if (!token) return false
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(token, 'base64').toString('utf8'),
		)
		if (typeof parsed !== 'object' || parsed === null) return false
		const apiKey: unknown = Reflect.get(parsed, 'apiKey')
		const appId: unknown = Reflect.get(parsed, 'appId')
		const regions: unknown = Reflect.get(parsed, 'regions')
		return (
			typeof apiKey === 'string' &&
			apiKey.length > 0 &&
			typeof appId === 'string' &&
			appId.length > 0 &&
			Array.isArray(regions)
		)
	} catch {
		return false
	}
}

export const UPLOADTHING_NOT_CONFIGURED =
	'UploadThing is not configured. Set UPLOADTHING_TOKEN to the token from the UploadThing dashboard.'
