/** What the server says without being asked, for as long as a view wants to hear it. */
import { socket } from '$lib/socket';

type EventSocket = { on: (event: string, fn: (payload?: any) => void) => void; off: (event: string, fn: (payload?: any) => void) => void };

/** Calls `onEvent` for this event on whatever connection is current: a reconnect brings a new one. Returns the unsubscribe. */
export function onServerEvent(event: string, onEvent: (payload?: any) => void): () => void {
	let bound: EventSocket | null = null;
	const stop = socket.subscribe((next: EventSocket | null) => {
		if (next === bound) return;
		bound?.off(event, onEvent);
		bound = next ?? null;
		bound?.on(event, onEvent);
	});
	return () => {
		stop();
		bound?.off(event, onEvent);
		bound = null;
	};
}
