/** A browser gives a page on plain http no microphone. Whoever wants to call there reads why, once, in words for people. */
import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect } from '../../test/callCoreFixture';
import en from './i18n/locales/en.json';

const { answerCall, joinVoiceChannel, startCall, startGroupCall } = await import('./calling_impl_core');
const { groupMembership } = await import('./groupAccess');
const { activeCallSessionId, callOfflineNotice, incomingCall, outgoingCall } = await import('./callingStateStores');
const { NoMediaHereError } = await import('./noMediaHere');
const { toasts } = await import('./toast');

const page = globalThis as { isSecureContext?: boolean };
const { mediaDevices } = navigator;
const give = (value: unknown) => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value });
afterEach(() => { give(mediaDevices); delete page.isSecureContext; });

test('a call that cannot start says so and rings nobody', async () => {
	give(undefined);
	const socket = connect();
	await expect(startCall(socket as never, 'user-2')).rejects.toBeInstanceOf(NoMediaHereError);
	const { current, queued } = get(toasts);
	expect([current, ...queued].map((toast) => toast?.message)).toEqual([en.calls.no_mic_http]);
	expect(get(callOfflineNotice)).toBeNull(); // the connection is not to blame
	expect([get(outgoingCall), get(activeCallSessionId), socket.sent]).toEqual([null, null, []]);
});

const group = { id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
test('nor does a group call or a voice room: the server never hears of it', async () => {
	give(undefined);
	const socket = connect();
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply(group as never, realm);
	groupMembership.finishInit(realm);
	await expect(startGroupCall(socket as never, 'group', 'Group')).rejects.toBeInstanceOf(NoMediaHereError);
	expect([get(outgoingCall), socket.sent]).toEqual([null, []]);
	// Answered here, the call stops on this page only: the laptop beside it goes on ringing.
	incomingCall.set({ userId: 'user-2', username: 'Ann', channelId: 'group', scope: 'group' } as never);
	await expect(answerCall(socket as never, 'user-2', false, { channelId: 'group' } as never)).rejects.toBeInstanceOf(NoMediaHereError);
	expect([get(incomingCall), socket.sent]).toEqual([null, []]);
	await expect(joinVoiceChannel(socket as never, 'room')).rejects.toBeInstanceOf(NoMediaHereError);
	expect(socket.sent.map(([name]) => name).filter((name) => /^voice-channel-(join|subscribe)$/.test(name))).toEqual([]);
});

test('no address and no name of a browser part in it; with https it is the browser', () => {
	expect(new NoMediaHereError().message).toBe(en.calls.no_mic_http);
	page.isSecureContext = true;
	expect(new NoMediaHereError().message).toBe(en.calls.no_mic_browser);
	for (const words of [en.calls.no_mic_http, en.calls.no_mic_browser]) expect(words).not.toMatch(/\d|mediaDevices|secure|LAN|\bAPI\b/);
});
