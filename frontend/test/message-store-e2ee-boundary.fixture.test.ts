import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

let encryptCalls = 0;
let prepareCalls = 0;
const emitted: Array<{ event: string; payload: any }> = [];
const socket = {
	id: 'socket-test',
	connected: true,
	emit(event: string, payload: any) { emitted.push({ event, payload }); }
};
const connection = writable(true);
let localQueue: { enqueue: (action: any) => Promise<void> } | null = null;
let releaseEncryption: (() => void) | null = null;
/** What sealing gives back in a private chat that is sealed. */
let sealed: null | { wireText: string; wireType: 'text'; wireOptions: Record<string, unknown>; epoch: number } = null;

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
mock.module('../src/lib/socketConnection', () => ({
	getSocket: () => socket,
	connected: connection
}));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => localQueue && { noteAttempt: async () => {}, ...localQueue } }));
mock.module('../src/lib/api/channelAccess', () => ({ ensureChannelMembership: async () => {}, fetchChannel: async () => new Response('{}') }));
mock.module('../src/lib/groupAccess', () => ({
	groupMembership: {
		acceptsContent: () => true,
		realm: () => 'test',
		tracks: () => false,
		capture: () => null,
		current: () => true
	}
}));
mock.module('../src/lib/authSession', () => ({
	authSessionGeneration: () => 1,
	getAuthToken: () => null,
	getGuestSessionId: () => null,
	onAuthSessionCleared: () => () => {}
}));
mock.module('../src/lib/serverUrl', () => ({
	getServerUrl: () => 'http://example.invalid',
	activeServerUrl: writable('http://example.invalid'),
	normalizeServerUrl: (value: string) => value
}));
mock.module('../src/lib/messageDelivery', () => ({
	UNCONFIRMED_MESSAGE: 'unconfirmed',
	isOwnMessage: () => false,
	PATIENT_RECEIPT_MS: 1,
	serverKnowsRepeats: () => false,
	messageDeliveries: {
		start: () => () => {},
		has: () => false,
		unconfirm: () => {}
	}
}));
mock.module('../src/lib/e2ee', () => ({
	E2EE_MESSAGE_PREFIX: 'wabi-e2ee-v1:',
	encryptMessageForChannel: async () => {
		encryptCalls += 1;
		if (releaseEncryption) await new Promise<void>((resolve) => { releaseEncryption = resolve; });
		return sealed;
	},
	knownReadable: () => false,
	standing: () => 'readable',
	askStanding: async () => {},
	whenTold: () => {},
	prepareIncomingE2eeMessage: async (_channelId: string, message: any) => {
		prepareCalls += 1;
		return message;
	}
}));
mock.module('../src/lib/toast', () => ({ showToast: () => {}, toast: () => {} }));
mock.module('../src/lib/fileLinks/uploadLinkStore', () => ({ signUploadUrl: (url: string) => url }));

const channels = writable<any[]>([]);
mock.module('../src/lib/channelStore', () => ({ channels }));

const { sendMessage, channelMessages } = await import('../src/lib/messageStore');
(await import('../src/lib/wabidb/scopes/registry')).bootstrapCoreScopes();
const { forwardMessage } = await import('../src/lib/forwardMessage');
const { currentUser } = await import('../src/lib/presenceStore');
const { markE2eeObserved } = await import('../src/lib/e2eeEnvelope');

describe('message E2EE boundary', () => {
	beforeEach(() => {
		encryptCalls = 0;
		prepareCalls = 0;
		emitted.length = 0;
		socket.connected = true;
		connection.set(true);
		localQueue = null;
		releaseEncryption = null;
		sealed = null;
		channelMessages.set({});
		currentUser.set({ id: 'u1', username: 'tester', color: '#fff', status: 'online' } as any);
	});

	test('known shared channels do not probe the private-room E2EE path', async () => {
		channels.set([{ id: 'public', type: 'text' }]);
		const result = await sendMessage('public', 'hello shared channel');
		expect(result.ok).toBe(true);
		expect(encryptCalls).toBe(0);
		expect(emitted.some((entry) => entry.event === 'message')).toBe(true);
	});

	test('DMs still attempt E2EE and remain fail-closed at that boundary', async () => {
		channels.set([{ id: 'private', type: 'dm' }]);
		const result = await sendMessage('private', 'hello dm');
		expect(result.ok).toBe(true);
		expect(encryptCalls).toBe(1);
	});

	test('unknown channels still attempt E2EE instead of assuming plaintext is safe', async () => {
		channels.set([]);
		const result = await sendMessage('unknown', 'hello');
		expect(result.ok).toBe(true);
		expect(encryptCalls).toBe(1);
	});

	test('a DM send stays in the draft when the socket drops during encryption', async () => {
		channels.set([{ id: 'private', type: 'dm' }]);
		releaseEncryption = () => {};
		const sending = sendMessage('private', 'phone message');
		while (encryptCalls === 0 || !releaseEncryption) await Bun.sleep(0);
		socket.connected = false;
		connection.set(false);
		releaseEncryption?.();
		const result = await sending;
		expect(result).toEqual({ ok: false, reason: 'no_socket' });
		expect(emitted).toEqual([]);
		expect(get(channelMessages).private).toBeUndefined();
	});

	test('a DM send queues under its account when connection drops during encryption', async () => {
		channels.set([{ id: 'private', type: 'dm' }]);
		const queued: any[] = [];
		localQueue = { enqueue: async (action) => { queued.push(action); } };
		releaseEncryption = () => {};
		const sending = sendMessage('private', 'phone message');
		while (encryptCalls === 0 || !releaseEncryption) await Bun.sleep(0);
		socket.connected = false;
		connection.set(false);
		releaseEncryption?.();
		const result = await sending;
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.queuedOffline).toBe(true);
		expect(emitted).toEqual([]);
		expect(queued).toHaveLength(1);
		expect(queued[0].payload.text).toBe('phone message');
	});

	test('a sealed chat takes no file that lies open, whoever hands it over, and a GIF or an emoji as before', async () => {
		channels.set([{ id: 'private', type: 'dm' }]);
		sealed = { wireText: 'wabi-e2ee-v1:opaque', wireType: 'text', wireOptions: { encrypted: true }, epoch: 1 };
		const open = { fileUrl: '/uploads/lake.png', fileName: 'lake.png', fileSize: 9 };
		const closed = { ...open, fileUrl: '/uploads/boat.wabi', attachmentEncryption: { epoch: 1, fileId: 'boat' } };
		for (const options of [open, { files: [open] }, { files: [closed, open] }]) {
			expect(await sendMessage('private', 'By the lake', 'file', options)).toEqual({ ok: false, reason: 'files_stay' });
		}
		expect(emitted).toEqual([]);
		expect(get(channelMessages).private).toBeUndefined();
		for (const options of [closed, { files: [closed, closed] }]) expect(await sendMessage('private', 'By the lake', 'file', options)).toMatchObject({ ok: true });
		expect(await sendMessage('private', '', 'gif', { gifUrl: 'https://gifs.example/wave.gif' })).toMatchObject({ ok: true });
		expect(await sendMessage('private', ':wave:', 'emoji', { emojiUrl: '/uploads/wave.webp', emojiName: 'wave' })).toMatchObject({ ok: true });
		// The server can read along there, and the file with it.
		sealed = null;
		expect(await sendMessage('private', 'By the lake', 'file', open)).toMatchObject({ ok: true });
	});

	test('the chat got another key while a file went up: whoever still has the file hears it, and nothing leaves', async () => {
		channels.set([{ id: 'private', type: 'dm' }]);
		sealed = { wireText: 'wabi-e2ee-v1:opaque', wireType: 'text', wireOptions: { encrypted: true }, epoch: 2 };
		const boat = (epoch: number) => ({ fileUrl: '/uploads/boat.wabi', fileName: 'boat.png', fileSize: 9, attachmentEncryption: { epoch, fileId: 'boat' } });
		for (const options of [boat(1), { files: [boat(2), boat(1)] }]) {
			expect(await sendMessage('private', 'By the lake', 'file', options, { filesStillHere: true })).toEqual({ ok: false, reason: 'files_old_key' });
		}
		expect(emitted).toEqual([]);
		expect(get(channelMessages).private).toBeUndefined();
		expect(await sendMessage('private', 'By the lake', 'file', boat(2), { filesStillHere: true })).toMatchObject({ ok: true });
		// Nobody can have it go up once more: better a file for those who were there than none.
		expect(await sendMessage('private', 'By the lake', 'file', boat(1))).toMatchObject({ ok: true });
	});

	describe('forwarding', () => {
		const soup = { id: 'm1', user: 'a', text: 'soup at seven', type: 'text', timestamp: 1 } as any;
		const recipe = { ...soup, type: 'file', fileUrl: '/uploads/recipe.pdf', fileName: 'recipe.pdf', fileSize: 9 };

		test('without a connection it waits like any other message, and the room shows it', async () => {
			channels.set([{ id: 'public', type: 'text' }]);
			connection.set(false);
			const queued: any[] = [];
			localQueue = { enqueue: async (action) => { queued.push(action); } };
			expect(await forwardMessage('public', soup)).toMatchObject({ ok: true, queuedOffline: true });
			expect(queued).toHaveLength(1);
			expect(queued[0]).toMatchObject({ type: 'send-message', payload: { channelId: 'public', text: 'soup at seven' } });
			expect(queued[0].payload.clientMessageId).toBeTruthy();
			expect(get(channelMessages).public).toMatchObject([{ text: 'soup at seven', deliveryState: 'queued' }]);
		});

		test('into a sealed chat the words go sealed', async () => {
			channels.set([{ id: 'private', type: 'dm' }]);
			sealed = { wireText: 'wabi-e2ee-v1:opaque', wireType: 'text', wireOptions: { encrypted: true }, epoch: 1 };
			expect(await forwardMessage('private', soup)).toMatchObject({ ok: true });
			expect(emitted.map(({ payload }) => payload.text)).toEqual(['wabi-e2ee-v1:opaque']);
		});

		test('a file of another room stays out of a sealed chat, and nothing of it is sent', async () => {
			channels.set([{ id: 'private', type: 'dm' }]);
			sealed = { wireText: 'wabi-e2ee-v1:opaque', wireType: 'text', wireOptions: { encrypted: true }, epoch: 1 };
			for (const message of [recipe, { ...soup, type: 'file', files: [{ fileUrl: '/uploads/recipe.pdf', fileName: 'recipe.pdf', fileSize: 9 }] }]) {
				expect(await forwardMessage('private', message)).toEqual({ ok: false, reason: 'files_stay' });
			}
			expect(emitted).toEqual([]);
			expect(get(channelMessages).private).toBeUndefined();
			sealed = null;
			expect(await forwardMessage('private', recipe)).toMatchObject({ ok: true });
		});

		test('a message that arrived sealed is not forwarded, whoever asks', async () => {
			channels.set([{ id: 'public', type: 'text' }]);
			for (const message of [markE2eeObserved({ ...soup }), { ...soup, text: 'wabi-e2ee-v1:opaque' }]) {
				expect((await forwardMessage('public', message)).ok).toBe(false);
			}
			expect(emitted).toEqual([]);
		});
	});

	test('encrypted scan cache skips repeats but releases removed messages', async () => {
		const encrypted = { id: 'm1', text: 'wabi-e2ee-v1:opaque' } as any;
		channelMessages.set({ private: [encrypted] });
		await Bun.sleep(0);
		expect(prepareCalls).toBe(1);
		channelMessages.set({ private: [encrypted] });
		await Bun.sleep(0);
		expect(prepareCalls).toBe(1);
		channelMessages.set({ private: [] });
		channelMessages.set({ private: [encrypted] });
		await Bun.sleep(0);
		expect(prepareCalls).toBe(2);
	});
});
