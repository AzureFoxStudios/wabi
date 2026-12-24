/**
 * Svelte action: play a call's MediaStream on an <audio> or <video> element.
 *
 * Setting `srcObject` restarts the player even when the value is the same stream, and the call
 * surfaces redraw many times a second while people speak. So it is set only when the stream is a
 * different one; tracks added to or removed from the same stream are followed by the player itself.
 */
export function bindMediaStream(node: HTMLMediaElement, stream: MediaStream | null) {
	const show = (next: MediaStream | null) => {
		if (node.srcObject !== next) node.srcObject = next;
	};
	show(stream ?? null);
	return {
		update: (next: MediaStream | null) => show(next ?? null),
		destroy: () => show(null)
	};
}
