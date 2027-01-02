import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { PrivacyState } from './privacy/privacyState';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
/** What was handed to the part that connects. */
let sent: unknown[][] = [];
mock.module('./p2pFileTransfer', () => ({ sendFileP2P: async (...what: unknown[]) => void sent.push(what) }));
const opened = mock((_room: string) => {});
mock.module('./channelNavigation', () => ({ openChannel: opened }));
/** What this device knows of the chat with kai; nothing before it has asked. */
let status: { serverReadableSelected: boolean; serverReadableAllowedByMe: boolean } | null = null;
mock.module('./dm/dmE2eeState', () => ({ cachedE2eeStatus: (room: string) => (room === 'dm-kai' ? status : null) }));
(await import('$lib/i18n')).initI18n();
const { sameNetworkOnly, transfersTab } = await import('./fileTransfers');
const { activeRightTab } = await import('./layoutStoreStates');
const { currentUser, users } = await import('./presenceIdentity');
const { sharedIntoRoom } = await import('./share/sharedIntoRoom');
const { connected } = await import('./socketConnectionState');
const { expressionScope } = await import('./stickers/preferences');
const { toasts } = await import('./toast');
const { directFileRow, pickDirectFiles, sendStraight } = await import('./directFileSend');

const KAI = { id: 'member-2', dbUserId: 2, username: 'kai', isRegistered: true } as never;
const IP_NOTE = "You see each other's IP address: the sender's comes with the question, the other one's with the yes.";
/** The server can read every message of this chat, and nobody had to choose that. */
const OLDER = { serverReadableSelected: false, serverReadableAllowedByMe: false };
const file = new File(['hello'], 'plan.txt');
/** The row as a person meets it: what it says, and whether it can be pressed. */
function row(person: unknown): (string | boolean | undefined)[] {
	const [entry] = get(directFileRow)(person as never, () => {});
	return entry ? [entry.label, entry.hint, !entry.disabled] : [];
}
/** The message field of the chat with kai. `isConnected` is false once another chat has taken its place. */
const field = (files: File[] = [], isConnected = true) => ({ value: 'before', files, isConnected, onchange: null as (() => void) | null, click: mock(() => {}) });
/** Presses the row and picks these in the file window. `meanwhile` happens while that is open. */
async function pick(files: File[], privacy: PrivacyState = 'checking', isConnected = true, meanwhile = () => {}): Promise<void> {
	const input = field(files, isConnected);
	pickDirectFiles(KAI, { input: input as never, room: 'dm-kai', privacy: () => privacy, upload: () => {} });
	expect([input.value, input.click.mock.calls.length]).toEqual(['', 1]);
	meanwhile();
	input.onchange?.();
	await import('./p2pFileTransfer');
	await new Promise((next) => setTimeout(next, 0));
}

beforeEach(() => {
	sent = [];
	status = OLDER;
	sameNetworkOnly.set('');
	currentUser.set({ id: 'socket-1', dbUserId: 1, username: 'mira' } as never);
	toasts.clear();
	Object.assign(globalThis, { RTCPeerConnection: class {} });
	connected.set(true);
	users.set([{ id: 'socket-2', dbUserId: 2, username: 'kai', status: 'active' } as never]);
	activeRightTab.set('users');
});

describe('a file straight to the other person of a private chat', () => {
	test('the row says what it shows them, and why it cannot be pressed', () => {
		expect(row(KAI)).toEqual(['Send straight to kai', IP_NOTE, true]);
		// The server had neither STUN nor a relay when this page last looked. On another one that says nothing.
		sameNetworkOnly.set(get(expressionScope));
		expect(row(KAI)[1]).toBe(`On this server it only works in the same network. ${IP_NOTE}`);
		sameNetworkOnly.set('elsewhere');
		expect(row(KAI)[1]).toBe(IP_NOTE);
		expect(row(null)).toEqual([]);
		Object.assign(globalThis, { window: { location: { pathname: '/detached' } } });
		expect(row(KAI)).toEqual([]);
		Reflect.deleteProperty(globalThis, 'window');
		expect(row({ ...(KAI as object), isBot: true })).toEqual(['Send straight to kai', 'kai cannot get files this way.', false]);
		expect(row({ ...(KAI as object), highestRole: 'guest' })).toEqual(['Send straight to kai', 'kai cannot get files this way.', false]);
		users.set([]);
		expect(row(KAI)).toEqual(['Send straight to kai', 'Offline', false]);
		connected.set(false);
		expect(row(KAI)).toEqual(['Send straight to kai', 'Not connected', false]);
		Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
		expect(row(KAI)).toEqual(['Send straight to kai', "This app's web engine cannot make direct connections.", false]);
	});

	test('what is picked goes to that person, and the list of what is on its way opens', async () => {
		await pick([]);
		expect([sent.length, get(activeRightTab)]).toEqual([0, 'users']);
		await pick([file, file]);
		expect(sent.map((what) => what.slice(0, 2))).toEqual([[{ id: 'user-2', name: 'kai' }, file], [{ id: 'user-2', name: 'kai' }, file]]);
		expect([get(transfersTab), get(activeRightTab)]).toEqual(['outgoing', 'transfers']);
	});

	test('what one person picks is not sent by the next one who signs in, and not offered to them either', async () => {
		await pick([file], 'checking', true, () => currentUser.set({ id: 'socket-3', dbUserId: 3, username: 'tomo' } as never));
		expect([sent, get(activeRightTab)]).toEqual([[], 'users']);
		await sendStraight(Promise.reject(new Error('Failed to fetch dynamically imported module')), KAI, [file], { input: field() } as never, 'mira');
		expect(toasts.snapshot().current).toBeFalsy();
	});

	test('the name goes past the server only where it can read along anyway', async () => {
		for (const room of ['server-readable', 'server-readable-by-choice', 'encryption-pending', 'experimental-encryption', 'checking'] as const) await pick([file], room);
		// Another chat is on the screen by then, and what is said here is about that one.
		await pick([file], 'server-readable', false);
		expect(sent.map(([, , options]) => options)).toEqual([false, false, true, true, true, true].map((nameless) => ({ nameless })));
	});

	test('a chat that somebody else made readable is not that for me until I choose it too', async () => {
		status = { serverReadableSelected: true, serverReadableAllowedByMe: false };
		await pick([file], 'server-readable');
		status = { serverReadableSelected: true, serverReadableAllowedByMe: true };
		await pick([file], 'server-readable-by-choice');
		status = null;
		await pick([file], 'server-readable');
		expect(sent.map(([, , options]) => options)).toEqual([{ nameless: true }, { nameless: false }, { nameless: true }]);
	});

	test('when the part that connects does not load, it is said and the file is still there to upload', async () => {
		const upload = mock((_files: File[]) => {});
		const at = { input: field(), room: 'dm-kai', privacy: () => 'checking' as const, upload };
		await sendStraight(Promise.reject(new Error('Failed to fetch dynamically imported module')), KAI, [file], at as never);
		const { current } = toasts.snapshot();
		expect([current?.message, current?.action, sent.length]).toEqual(['Direct files to kai are not possible right now. Upload it instead.', 'Upload file', 0]);
		expect(upload).not.toHaveBeenCalled();
		toasts.act(current!.id);
		expect(upload.mock.calls).toEqual([[[file]]]);

		// They have gone to another chat: it opens the one they picked it in, and the file waits for its message field.
		toasts.clear();
		at.input.isConnected = false;
		await sendStraight(Promise.reject(new Error('Failed to fetch dynamically imported module')), KAI, [file], at as never);
		toasts.act(toasts.snapshot().current!.id);
		const waiting = get(sharedIntoRoom);
		expect([upload.mock.calls.length, opened.mock.calls, waiting?.channelId, waiting?.files]).toEqual([1, [['dm-kai']], 'dm-kai', [file]]);
	});
});
