/**
 * The parts of meetings that nobody waits for while the app opens. One that did not arrive,
 * as on a bad line, is asked for again the next time it is needed.
 */
import { writable } from 'svelte/store';

function later<Part>(load: () => Promise<{ default: Part }>) {
	const part = writable<Part | null>(null);
	let asked = false;
	const bring = (): void => {
		if (asked) return;
		asked = true;
		load().then((module) => part.set(module.default), () => { asked = false; });
	};
	return { subscribe: part.subscribe, bring };
}
export const meetingRow = later(() => import('./MeetingRow.svelte'));
export const meetingNews = later(() => import('./MeetingNews.svelte'));
