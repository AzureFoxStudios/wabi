import { isWebKitGtk } from './mediaCapabilities';

/**
 * Puts a stream into an <audio> or <video> element. Everything that shows or reads a live stream goes through here.
 *
 * Setting `srcObject` restarts the player even when the value is the same stream, and the call
 * surfaces redraw many times a second while people speak. So it is set only when the stream is a
 * different one; tracks added to or removed from the same stream are followed by the player itself.
 *
 * The web engine of the Linux app (WebKitGTK from 2.54 on) puts a player to sleep that is made for a muted video
 * nobody sees yet, and never wakes one that plays a live stream: it stays black for good. So there a video is muted
 * right after its player was made, before anything can be heard.
 */
export function putStream(node: HTMLMediaElement, next: MediaStream | null): void {
	if (node.srcObject === next) return;
	if (next && node.muted && isWebKitGtk()) {
		node.muted = false;
		node.addEventListener('loadstart', () => { node.muted = true; }, { once: true });
	}
	node.srcObject = next;
}

/** Svelte action: play a call's MediaStream on an <audio> or <video> element. */
export function bindMediaStream(node: HTMLMediaElement, stream: MediaStream | null) {
	putStream(node, stream ?? null);
	return {
		update: (next: MediaStream | null) => putStream(node, next ?? null),
		destroy: () => putStream(node, null)
	};
}
