import 'server-only'

// The app's import path for the transcription callback signer. The code is in
// transcription-callback-signing.ts, which has no `server-only` marker so the
// captions backfill script can load it outside Next; app code keeps importing
// from here, behind the marker.
export {
	TRANSCRIPTION_CALLBACK_SKEW_SECONDS,
	TRANSCRIPTION_CALLBACK_TTL_SECONDS,
	signTranscriptionCallback,
	signedTranscriptionCallbackUrl,
	verifyTranscriptionCallback,
} from './transcription-callback-signing'
