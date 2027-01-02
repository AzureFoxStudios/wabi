/** Somebody in the call whose media is not there is told apart from somebody who is just quiet. */
import { expect, mock, test } from 'bun:test';
import { readable, writable } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// The whole call engine, for one flag.
mock.module('$lib/calling', () => ({ isMuted: readable(false) }));
mock.module('$lib/callingLivekit', () => ({ viewLivekitScreenShare() {}, hideLivekitScreenShare() {} }));
const troubles = writable(new Map<string, string>()), overServer = writable(new Map<string, MediaStream>());
const state = { ...await import('$lib/callingVideoState') };
mock.module('$lib/callingVideoState', () => ({ ...state, selectedPictureTrouble: troubles, selectedRemoteVideo: overServer }));
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Grid } = await import('./CallParticipantGrid.svelte');
const { callTileId } = await import('$lib/callRenderModel');
const { activeGroupCall } = await import('$lib/callingStateStores');

test('a picture that stands still, whichever way it comes', () => {
	const shows = (...[trouble, still, straight]: Parameters<typeof state.cameraShows>) => { const { said, blank } = state.cameraShows(trouble, still, straight); return `${said ?? 'nothing'}, ${blank ? 'a face' : 'the picture'}`; };
	const ways = (trouble: Parameters<typeof shows>[0]) => [shows(trouble, false, null), shows(trouble, true, null), shows(trouble, false, 'open'), shows(trouble, true, 'open')];
	// Through the server while it moves and while it stands, straight while it moves and while it stands.
	expect(ways(null)).toEqual(['nothing, the picture', 'nothing, a face', 'nothing, the picture', 'nothing, a face']);
	expect(ways('small')).toEqual(['small, the picture', 'small, a face', 'nothing, the picture', 'small, a face']);
	expect(ways('still')).toEqual(['still, the picture', 'still, the picture', 'nothing, the picture', 'still, a face']);
	expect(ways('off')).toEqual(['off, a face', 'off, a face', 'nothing, the picture', 'off, a face']);
	expect(ways('gone')).toEqual(['gone, a face', 'gone, a face', 'nothing, the picture', 'gone, a face']);
	// The straight way is down, and the first picture through the server is still to come: it is not there to be looked at.
	expect([shows('still', false, 'down'), shows('still', true, 'down')]).toEqual(['still, the picture', 'still, a face']);
});

const stream = {} as MediaStream;
const tile = (id: string, extra: { kind?: string } & Record<string, unknown> = {}) => ({ id: callTileId(id, extra.kind === 'screen'), participantId: id, label: id, kind: 'avatar', stream, isLocal: false, isMuted: false, ...extra });
const stage = (tiles: object[]): string =>
	render(Grid as never, { props: {
		callId: 'test-call', orderedTiles: tiles, isSpeaking: () => false,
		personOf: () => ({ avatarUrl: null, color: undefined, initial: 'N' }), presenterOverlayVisible: false, activePresenterOverlayTileId: '',
		presenterOverlayTool: 'pen', presenterOverlayColor: '', presenterOverlayStrokeWidth: 1, presenterOverlayElementsByTile: {},
		onPresenterOverlayChange() {}, onPresenterOverlayActivate() {}
	} } as never).body;
const count = (html: string) => html.match(/>Disconnected</g)?.length ?? 0;

for (const [name, others] of [['the room', []], ['among pictures', [tile('bob', { kind: 'video' })]]] as const) {
	test(`${name}: only the one without media is marked`, () => {
		const people = [tile('theo'), tile('nora', { stream: null, isMuted: true }), tile('local', { isLocal: true, stream: null }), ...others];
		expect(count(stage(people))).toBe(1);
		expect(count(stage([tile('theo'), ...others]))).toBe(0);
		// Over the server nobody has a stream of their own: the call says that this person is in it.
		expect(count(stage([tile('theo'), tile('nora', { stream: null, listed: true }), ...others]))).toBe(0);
	});
}

test('a picture that a weak line made small, still or took away says so, one\'s own too', () => {
	const people = [
		tile('user-2', { kind: 'video' }), tile('3', { kind: 'video' }),
		tile('user-4'), tile('user-5', { kind: 'screen' }), tile('local', { kind: 'video', isLocal: true })
	];
	expect(stage(people)).not.toContain('Weak connection');
	troubles.set(new Map([['user-2:camera', 'still'], ['user-3:camera', 'gone'], ['user-4:camera', 'off'], ['user-5:screen', 'small'], ['own:camera', 'small']]));
	const html = stage(people);
	const of = (id: string) => html.split(`data-tile-id="${id}"`)[1]?.split('data-tile-id="')[0] ?? '';
	troubles.set(new Map());
	const [two, three, four, screen, own] = ['user-2', 'user-3', 'user-4', 'user-5:screen', 'local'].map(of);
	expect(two).toContain('Weak connection: still picture');
	expect(two).not.toMatch(/<video[^>]* hidden/);
	expect(three).toContain('No picture is coming');
	expect(three).toMatch(/<video[^>]* hidden/); // not the last picture
	expect(three).toContain('class="stamp');
	expect(four).toContain('Weak connection: no picture');
	expect(screen).toContain('Weak connection<');
	expect(own).toContain('Weak connection<');
});

test('a screen in a LiveKit room can be asked for and stopped, and nothing stands for it as if it were black', () => {
	const marks = { __wabiLivekitShare: true, __wabiLivekitShareOwnerId: 'user-5', __wabiLivekitSharePending: true, __wabiLivekitShareViewing: false };
	const shared = { ...marks } as unknown as MediaStream, html = () => stage([tile('user-5', { kind: 'screen', stream: shared }), tile('local', { isLocal: true, stream: null })]).split('data-tile-id="user-5:screen"')[1].split('data-tile-id="')[0];
	const button = (words: string) => new RegExp(`<button[^>]*>${words}</button>`).exec(html())?.[0];
	expect(button('View')).toBeDefined();
	expect(button('View')).not.toContain('disabled');
	expect(html()).toContain('Nothing is downloaded until you open it.');
	expect(html()).not.toMatch(/<video|class="stamp/);
	Object.assign(shared, { __wabiLivekitShareViewing: true }); // the same stream goes on standing for it
	expect(button('View')).toContain('disabled');
	expect(html()).toContain('Connecting to the screen');
	Object.assign(shared, { __wabiLivekitSharePending: false });
	expect(html()).toMatch(/<video(?![^>]* hidden)/);
	expect(button('View')).toBeUndefined();
	expect(button('Stop viewing')).toBeDefined();
	expect(stage([tile('user-5', { kind: 'screen' })])).not.toContain('Stop viewing'); // one that comes by itself
});

test('in a group: a camera that comes straight from the other computer stays, however weak the way through the server is', () => {
	const bob = [tile('user-2', { kind: 'video' })];
	const good = (html: string) => /<video(?![^>]* hidden)/.test(html) && !html.includes('class="stamp') && !html.includes('class="away');
	activeGroupCall.set({ id: 'team', name: 'Team' });
	for (const trouble of ['small', 'still', 'off', 'gone']) {
		troubles.set(new Map([['user-2:camera', trouble]]));
		overServer.set(new Map([['user-2:camera', {} as MediaStream]]));
		expect(good(stage(bob))).toBe(true);
		overServer.set(new Map([['user-2:camera', stream]])); // the one on the screen is the one over the server
		expect(good(stage(bob))).toBe(false);
	}
	overServer.set(new Map());
	// The way between the two computers is down and nothing came over the server yet: what is known is said at once.
	expect(stage([{ ...bob[0], isDown: true }])).toContain('No picture is coming');
	// What stands at one's own camera is about its way to the server, too.
	troubles.set(new Map([['own:camera', 'off']]));
	expect(stage([tile('local', { kind: 'video', isLocal: true })])).toContain('Weak connection: no picture');
	troubles.set(new Map([['user-2:camera', 'gone']]));
	activeGroupCall.set(null); // two people have one way, and what is said is about that one
	expect(good(stage(bob))).toBe(false);
	troubles.set(new Map());
});
