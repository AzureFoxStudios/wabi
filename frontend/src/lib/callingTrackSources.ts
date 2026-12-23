import type { Track } from 'livekit-client';

/**
 * LiveKit's names for the four things a person can publish. Spelled out here so the call code can
 * sort tracks without downloading the library, which only a call needs. The values are checked
 * against the library in callingLivekitLazy.test.ts.
 */
export const TRACK_SOURCE = {
	Camera: 'camera' as Track.Source.Camera,
	Microphone: 'microphone' as Track.Source.Microphone,
	ScreenShare: 'screen_share' as Track.Source.ScreenShare,
	ScreenShareAudio: 'screen_share_audio' as Track.Source.ScreenShareAudio
};
