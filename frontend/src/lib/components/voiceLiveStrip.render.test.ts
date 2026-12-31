/** The small pictures above the message box say what is wrong with one, as the call itself does. */
import { expect, mock, test } from 'bun:test';
import { readable, writable } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// The whole call engine, for two flags.
mock.module('$lib/calling', () => ({ isInCall: readable(true), callMode: readable('channel'), openChannelCallPanel() {} }));
mock.module('$lib/presenceStore', () => ({ voiceChannelMembers: readable({ den: [{ userId: 'user-2', username: 'Theo' }, { userId: 'user-3', username: 'Sam' }] }) }));
const picture = {} as MediaStream, troubles = writable(new Map<string, string>());
const state = { ...await import('$lib/callingVideoState') };
mock.module('$lib/callingVideoState', () => ({
	...state, selectedPictureTrouble: troubles, selectedLocalVideoActive: readable(true), selectedLocalVideo: readable(new Map([['camera', picture]])),
	selectedRemoteVideo: readable(new Map([['user-2:camera', picture], ['user-3:camera', picture], ['user-3:screen', picture], ['user-9:camera', picture]]))
}));
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Strip } = await import('./VoiceLiveStrip.svelte');
const tiles = () => render(Strip as never, { props: {} } as never).body.split('<button').slice(1);

test('a picture that a weak line made still says so, and one that is off or does not come any more is not shown as if it did', () => {
	expect(tiles().join()).not.toContain('Weak connection');
	troubles.set(new Map([['user-2:camera', 'still'], ['user-3:camera', 'off'], ['user-9:camera', 'gone'], ['own:camera', 'small']]));
	const [theo, sam, screen, somebody, own] = tiles();
	troubles.set(new Map());
	expect(theo).toContain('aria-label="Open the call: Theo, Weak connection: still picture"');
	expect(theo).toContain('<video');
	expect(sam).toContain('Weak connection: no picture');
	expect(sam).not.toContain('<video');
	expect(screen).toContain('aria-label="Open the call: Sam’s screen"');
	expect(screen).toContain('<video');
	expect(somebody).toContain('No picture is coming');
	expect(somebody).not.toContain('<video');
	expect(own).toContain('Weak connection<');
});
