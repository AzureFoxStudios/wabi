/** The mark on somebody who speaks, when their voice comes over the server. */
import { afterAll, expect, setSystemTime, test } from 'bun:test';
import { get } from 'svelte/store';

let look = () => {};
(globalThis as any).window ??= {};
const { setInterval: before } = window;
window.setInterval = ((run: () => void) => { look = run; return 1; }) as never;
const { notifyRelayAudioActivity } = await import('./callingAudioMonitors');
const { speakingUsers } = await import('./callingStateStores');
afterAll(() => { window.setInterval = before; setSystemTime(); });

test('is under the name the lists of people use, comes once and goes when the voice stops', () => {
	const seen: string[][] = [];
	const stop = speakingUsers.subscribe((users) => seen.push([...users]));
	setSystemTime(new Date(1_000_000));
	for (let piece = 0; piece < 25; piece++) notifyRelayAudioActivity('2'); // the server names people by number
	expect(seen).toEqual([[], ['user-2']]);
	setSystemTime(new Date(1_000_600)); look();
	expect(get(speakingUsers).has('user-2')).toBe(true);
	setSystemTime(new Date(1_000_800)); look();
	expect(seen).toEqual([[], ['user-2'], []]);
	stop();
});
