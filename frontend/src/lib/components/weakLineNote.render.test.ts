/** What the line above the pictures says when one's own connection is weak. */
import { afterEach, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// The whole call engine, for one button.
mock.module('$lib/callingWabidb', () => ({ showPicturesAgain() {} }));
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { wabidbPictureTrouble } = await import('$lib/pictureTrouble');
const { default: Note } = await import('./WeakLineNote.svelte');
afterEach(() => wabidbPictureTrouble.set(new Map()));

const note = (what: string[], straight?: string[]): string => {
	wabidbPictureTrouble.set(new Map([['call', new Map(what.map((key) => [key, 'off'] as const))]]));
	const html = (render(Note as never, { props: { callId: 'call', straight } } as never) as { body: string }).body;
	return `${html.match(/role="status">([^<]*)/)![1]}${html.includes('<button') ? ` [${html.match(/<button[^>]*>([^<]*)/)![1]}]` : ''}`;
};
const ALL = 'The pictures are off for you', SOME = 'Some of what the others show is off for you', CAMERAS = 'The cameras are off for you', SOUND = 'Only the shared screen is left for you';

test('without a word when nothing is left out', () => {
	expect(note([])).toBe('');
	expect(note(['user-2:camera', 'own:camera'])).toBe(''); // the other side has the weak line, or one's own picture gave way
});

test('everything comes through the server: what is left out, and a button that brings it back', () => {
	expect(note(['own:pictures', 'user-2:camera'])).toContain(ALL);
	expect(note(['own:pictures'])).toContain('[Show them again]'); // at once, before the first picture is marked
	expect(note(['own:cameras', 'user-2:camera'])).toContain(CAMERAS);
	expect(note(['own:sound', 'own:cameras', 'user-2:camera'])).toContain(SOUND);
});

test('in a group some come straight from the other computer: only what is really missing counts', () => {
	expect(note(['own:pictures', 'user-2:camera'], ['user-2:camera'])).toBe('');
	expect(note(['own:cameras', 'user-2:camera', 'user-3:camera'], ['user-2:camera', 'user-3:camera'])).toBe('');
	expect(note(['own:pictures', 'user-2:camera', 'user-3:camera'], ['user-2:camera'])).toContain(SOME);
	expect(note(['own:pictures', 'user-2:camera', 'user-2:screen'], ['user-2:camera'])).toContain('[Bring it all back]');
	expect(note(['own:sound', 'own:cameras', 'user-2:camera'], ['user-2:camera'])).toContain(SOME); // the sound of the screen
	// Whoever shares has the weak line, and the screen is there: nothing is missing because of one's own.
	expect(note(['own:cameras', 'user-2:camera', 'user-3:screen'], ['user-2:camera'])).toBe('');
	expect(note(['own:pictures', 'user-2:camera', 'user-3:screen'], ['user-2:camera'])).toContain(SOME);
});
