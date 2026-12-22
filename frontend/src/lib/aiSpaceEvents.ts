/** Tells a view when what AI accounts may open has changed on this server. */
import { socket } from '$lib/socket';

const EVENTS = ['ai-space-updated', 'ai-space-default-updated', 'ai-space-marking-updated'];
type AiSpaceSocket = { on: (event: string, fn: (payload?: unknown) => void) => void; off: (event: string, fn: (payload?: unknown) => void) => void };

/** Calls `onChange` with the room's id, or null when any room may have changed. Returns the stop. */
export function watchAiSpaces(onChange: (channelId: string | null) => void): () => void {
	const handle = (payload?: unknown) => {
		const id = payload && typeof payload === 'object' ? (payload as { channelId?: unknown }).channelId : null;
		onChange(typeof id === 'string' ? id : null);
	};
	let bound: AiSpaceSocket | null = null;
	const stop = socket.subscribe((next: AiSpaceSocket | null) => {
		if (next === bound) return;
		for (const event of EVENTS) bound?.off(event, handle);
		bound = next ?? null;
		for (const event of EVENTS) bound?.on(event, handle);
		// A new connection may have missed a change.
		if (bound) onChange(null);
	});
	return () => {
		stop();
		for (const event of EVENTS) bound?.off(event, handle);
		bound = null;
	};
}
