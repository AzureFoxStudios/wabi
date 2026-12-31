import { isWebKitGtk } from './mediaCapabilities';

/** Videos of the Linux app that would be muted anywhere else. */
const withoutSound = new WeakSet<HTMLMediaElement>();

/**
 * Puts a stream into an <audio> or <video> element. Every live stream of a call goes through here, but for the one
 * that is recorded (callRecordingVideo.ts).
 *
 * Setting `srcObject` restarts the player even when the value is the same stream, and the call
 * surfaces redraw many times a second while people speak. So it is set only when the stream is a
 * different one; tracks added to or removed from the same stream are followed by the player itself.
 *
 * The web engine of the Linux app (WebKitGTK from 2.54 on) puts the player of a muted video to sleep while nobody
 * sees it, and never wakes one that plays a live stream: it stays black for good. So no video is muted there.
 * It gets the pictures of the stream alone, and there is nothing to hear.
 */
export function putStream(node: HTMLMediaElement, next: MediaStream | null): void {
	if (next && node.nodeName === 'VIDEO' && (node.muted || withoutSound.has(node)) && isWebKitGtk()) {
		withoutSound.add(node);
		node.muted = false;
		if (next.getAudioTracks().length) {
			const pictures = next.getVideoTracks(), now = (node.srcObject as MediaStream | null)?.getTracks();
			if (now?.length === pictures.length && pictures.every((track) => now.includes(track))) return;
			next = new MediaStream(pictures);
		}
	}
	if (node.srcObject !== next) node.srcObject = next;
}

/** Svelte action: play a call's MediaStream on an <audio> or <video> element. */
export function bindMediaStream(node: HTMLMediaElement, stream: MediaStream | null) {
	putStream(node, stream ?? null);
	return {
		update: (next: MediaStream | null) => putStream(node, next ?? null),
		destroy: () => putStream(node, null)
	};
}
