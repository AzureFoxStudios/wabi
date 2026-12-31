/**
 * Says when someone's camera has stopped sending pictures.
 *
 * Turning a camera off in a direct call only stops the frames: the stream, its track and its
 * `muted` flag stay as they were, and the player keeps the last picture, usually black. A camera
 * always produces frames, so a count that stands still means it is off (or the line is down).
 * Never use this for a shared screen: a still screen sends nothing for minutes.
 */
export const FRAME_CHECK_MS = 1200;
const STILL_CHECKS = 2;

type FrameSource = Pick<HTMLVideoElement, 'getVideoPlaybackQuality'> & Partial<Pick<HTMLVideoElement, 'requestVideoFrameCallback'>>;

export function watchCameraFrames(video: FrameSource, onchange: (still: boolean) => void): () => void {
	let last = -1;
	let quiet = 0;
	let still = false;
	// Firefox counts 0 pictures for every live stream, but it tells when it shows the next one.
	let shown = 0;
	let waiting = false;
	const askForNext = () => {
		if (waiting) return;
		waiting = true;
		video.requestVideoFrameCallback?.(() => { waiting = false; shown += 1; });
	};
	const timer = setInterval(() => {
		// A hidden page draws nothing; that says nothing about the camera.
		if (typeof document !== 'undefined' && document.hidden) return;
		const counted = video.getVideoPlaybackQuality().totalVideoFrames;
		if (!counted) {
			// It neither counts nor tells: nobody knows, so the picture stays.
			if (!video.requestVideoFrameCallback) return;
			askForNext();
		}
		const frames = counted || shown;
		quiet = frames === last ? quiet + 1 : 0;
		last = frames;
		const next = quiet >= STILL_CHECKS;
		if (next !== still) onchange((still = next));
	}, FRAME_CHECK_MS);
	return () => clearInterval(timer);
}
