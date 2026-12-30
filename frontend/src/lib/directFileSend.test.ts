import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { PrivacyState } from './privacy/privacyState';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
/** What was handed to the part that connects. */
let sent: unknown[][] = [];
mock.module('./p2pFileTransfer', () => ({ sendFileP2P: async (...what: unknown[]) => void sent.push(what) }));
const opened = mock((_room: string) => {});
mock.module('./channelNavigation', () => ({ openChannel: opened }));
(await import('$lib/i18n')).initI18n();
const { transfersTab } = await import('./fileTransfers');
const { activeRightTab } = await import('./layoutStoreStates');
const { users } = await import('./presenceIdentity');
const { sharedIntoRoom } = await import('./share/sharedIntoRoom');
const { connected } = await import('./socketConnectionState');
const { toasts } = await import('./toast');
const { directFileRow, pickDirectFiles, sendStraight } = await import('./directFileSend');

const KAI = { id: 'member-2', dbUserId: 2, username: 'kai', isRegistered: true } as never;
const file = new File(['hello'], 'plan.txt');
/** The row as a person meets it: what it says, and whether it can be pressed. */
function row(person: unknown): (string | boolean | undefined)[] {
	const [entry] = get(directFileRow)(person as never, () => {});
	return entry ? [entry.label, entry.hint, !entry.disabled] : [];
}
/** The message field of the chat with kai. `isConnected` is false once another chat has taken its place. */
const field = (files: File[] = [], isConnected = true) => ({ value: 'before', files, isConnected, onchange: null as (() => void) | null, click: mock(() => {}) });
/** Presses the row and picks these in the file window. */
async function pick(files: File[], privacy: PrivacyState = 'checking', isConnected = true): Promise<void> {
	const input = field(files, isConnected);
	pickDirectFiles(KAI, { input: input as never, room: 'dm-kai', privacy: () => privacy, upload: () => {} });
	expect([input.value, input.click.mock.calls.length]).toEqual(['', 1]);
	input.onchange?.();
	await import('./p2pFileTransfer');
	await new Promise((next) => setTimeout(next, 0));
}

beforeEach(() => {
	sent = [];
	toasts.clear();
	Object.assign(globalThis, { RTCPeerConnection: class {} });
	connected.set(true);
	users.set([{ id: 'socket-2', dbUserId: 2, username: 'kai', status: 'active' } as never]);
	activeRightTab.set('users');
});

describe('a file straight to the other person of a private chat', () => {
	test('the row says what it shows them, and why it cannot be pressed', () => {
		expect(row(KAI)).toEqual(['Send straight to kai', "Connecting directly shows each of you the other's IP address.", true]);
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

	test('the name goes past the server only where it can read along anyway', async () => {
		for (const room of ['server-readable', 'server-readable-by-choice', 'encryption-pending', 'experimental-encryption', 'checking'] as const) await pick([file], room);
		// Another chat is on the screen by then, and what is said here is about that one.
		await pick([file], 'server-readable', false);
		expect(sent.map(([, , options]) => options)).toEqual([false, false, true, true, true, true].map((nameless) => ({ nameless })));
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
