import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import type { Channel, User } from './socket-types';

// The real one brings the whole app along.
const channels = writable<Channel[]>([]);
mock.module('./channelStore', () => ({ channels }));
const accounts = [{ id: 7, name: 'gardener', kind: 'server_ai', keeperName: null, canRemove: false }];
mock.module('./roomAiPlace', () => ({ roomAiListOf: writable(() => ({ state: 'ready', accounts })), refreshRoomAis: async () => {} }));
const { _aiSeen, _aiSeenMessage, _clearAiSeen, aiNotes } = await import('./aiSeenLive');
const { PATIENCE_MS } = await import('./aiSeen');
const { currentUser, serverMembers } = await import('./presenceIdentity');

const words = (place: string) => (get(aiNotes)[place] ?? []).map((note) => `${note.name} ${note.kind}`);
const mine = (timestamp = Date.now()) => ({ id: 'm1', userId: 'user-2', text: 'Water the beans', timestamp });

describe('the private chat with an AI', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		channels.set([{ id: 'dm-1', type: 'dm', name: 'codex', otherUser: { id: 'user-7', username: 'codex' } }, { id: 'dm-2', type: 'dm', name: 'hana', otherUser: { id: 'user-9', username: 'hana' } }] as unknown as Channel[]);
		serverMembers.set([{ id: 'user-7', dbUserId: 7, username: 'codex', isBot: true }, { id: 'user-9', dbUserId: 9, username: 'hana' }] as unknown as User[]);
		currentUser.set({ id: 'user-2', dbUserId: 2, username: 'mina' } as unknown as User);
	});
	afterEach(() => { _clearAiSeen(); jest.useRealTimers(); channels.set([]); serverMembers.set([]); currentUser.set(null); });

	test('says that no answer came, without a call by name, and stops when one comes', () => {
		_aiSeenMessage('dm-1', mine(), true);
		jest.advanceTimersByTime(PATIENCE_MS.chat);
		expect(words('dm-1')).toEqual(['codex silent']);
		_aiSeenMessage('dm-1', { id: 'm2', userId: 'user-7', text: 'Done' }, false);
		expect(words('dm-1')).toEqual([]);
	});
	test('a person is not waited for', () => {
		_aiSeenMessage('dm-2', mine(), true);
		jest.advanceTimersByTime(PATIENCE_MS.chat);
		expect(words('dm-2')).toEqual([]);
	});
	test('a message that comes in a second time later on waits for nobody', () => {
		_aiSeenMessage('dm-1', mine(Date.now() - 2 * PATIENCE_MS.chat), true);
		jest.advanceTimersByTime(PATIENCE_MS.chat);
		expect(words('dm-1')).toEqual([]);
	});
	test('the word of the server is shown', () => {
		_aiSeen({ channelId: 'dm-1', threadId: null, messageId: 'm1', userId: 7, username: 'codex', seen: 'reading' });
		expect(words('dm-1')).toEqual(['codex reading']);
	});
});

describe('a room with an AI that was renamed', () => {
	beforeEach(() => {
		channels.set([{ id: 'ch-1', type: 'text', name: 'Kitchen' }] as unknown as Channel[]);
		serverMembers.set([{ id: 'user-7', dbUserId: 7, username: 'gardener', handle: 'codex', isBot: true }] as unknown as User[]);
	});
	afterEach(() => { _clearAiSeen(); jest.useRealTimers(); channels.set([]); serverMembers.set([]); });

	for (const [text, shown] of [['@gardener water?', true], ['@codex water?', true], ['@hana water?', false], ['codex, water?', false]] as const)
		test(`"${text}" ${shown ? 'waits for it' : 'waits for nobody'}`, async () => {
			jest.useFakeTimers();
			_aiSeenMessage('ch-1', { ...mine(), text }, true);
			for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
			jest.advanceTimersByTime(PATIENCE_MS.chat);
			expect(words('ch-1')).toEqual(shown ? ['gardener silent'] : []);
		});
});
