/**
 * Somebody pressed a notification or a link while the app was still starting: that place is what
 * they came for. It waits until the rooms are here, because the start of the connection puts the
 * last room on screen first, and pages that offer themselves (Welcome) leave it alone.
 */
import { get } from 'svelte/store';
import { channels } from './channelStore';
import { connected } from './socketConnection';

let asked = false;

export function noteAskedPlace(): void { asked = true; }
export function placeWasAsked(): boolean { return asked; }
/** The app was left (signed out): the next account starts with nothing asked. */
export function forgetAskedPlace(): void { asked = false; }

/** Runs once, after the start-up of the connection has put its own room on screen. */
export function whenRoomsAreHere(run: () => void): () => void {
	let over = false;
	let found = false;
	const stop = channels.subscribe((list) => {
		if (found || !list.length || !get(connected)) return;
		found = true;
		setTimeout(() => {
			stop();
			if (over) return;
			over = true;
			run();
		}, 0);
	});
	return () => { over = true; stop(); };
}
