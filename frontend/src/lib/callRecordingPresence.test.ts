import { describe, expect, test, beforeEach } from 'bun:test';
import { get } from 'svelte/store';
import {
	applyRemoteRecordingPresence,
	clearAllRecordingPresence,
	directCallRecordingParticipants,
	groupCallRecordingParticipants,
	keepRecorders,
	namedRecorders,
	namesRecorders,
	recordersIn,
	recordsUnderLock,
	removeDirectRecordingParticipant,
	signIsHere,
	voiceCallRecordingParticipants,
	whenSignIsHere
} from './callRecordingPresence';

beforeEach(() => {
	clearAllRecordingPresence();
});

describe('applyRemoteRecordingPresence — server delta reducer', () => {
	test('direct scope upserts then removes by recorder id', () => {
		applyRemoteRecordingPresence({
			active: true,
			scope: 'direct',
			recorder: { userId: 'user-2', username: 'alice' }
		});
		expect(get(directCallRecordingParticipants).map((p) => p.userId)).toEqual(['user-2']);

		// A second recorder appends without clobbering the first.
		applyRemoteRecordingPresence({
			active: true,
			scope: 'direct',
			recorder: { userId: 'user-3', username: 'bob' }
		});
		expect(get(directCallRecordingParticipants).map((p) => p.userId).sort()).toEqual(['user-2', 'user-3']);

		applyRemoteRecordingPresence({
			active: false,
			scope: 'direct',
			recorder: { userId: 'user-2' }
		});
		expect(get(directCallRecordingParticipants).map((p) => p.userId)).toEqual(['user-3']);
	});

	test('channel scope fans out into every reported channel list', () => {
		applyRemoteRecordingPresence({
			active: true,
			scope: 'channel',
			channelIds: ['ch-1', 'ch-2'],
			recorder: { userId: 'user-4', username: 'carol' }
		});
		expect(get(voiceCallRecordingParticipants)['ch-1'].map((p) => p.userId)).toEqual(['user-4']);
		expect(get(voiceCallRecordingParticipants)['ch-2'].map((p) => p.userId)).toEqual(['user-4']);

		// Deactivate removes from every channel and drops emptied keys.
		applyRemoteRecordingPresence({
			active: false,
			scope: 'channel',
			channelIds: ['ch-1', 'ch-2'],
			recorder: { userId: 'user-4' }
		});
		expect(get(voiceCallRecordingParticipants)['ch-1']).toBeUndefined();
		expect(get(voiceCallRecordingParticipants)['ch-2']).toBeUndefined();
	});

	test('group scope addresses the group store, not the voice store', () => {
		applyRemoteRecordingPresence({
			active: true,
			scope: 'group',
			channelIds: ['grp-1'],
			recorder: { userId: 'user-5', username: 'dave' }
		});
		expect(get(groupCallRecordingParticipants)['grp-1'].map((p) => p.userId)).toEqual(['user-5']);
		expect(get(voiceCallRecordingParticipants)).toEqual({});
	});

	test('back in a room, only those stay who record there now', () => {
		for (const channel of ['ch-1', 'ch-2']) for (const userId of ['user-1', 'user-2']) applyRemoteRecordingPresence({ active: true, scope: 'channel', channelIds: [channel], recorder: { userId } });
		keepRecorders('ch-1', ['user-2']);
		expect(get(voiceCallRecordingParticipants)['ch-1'].map((p) => p.userId)).toEqual(['user-2']);
		keepRecorders('ch-1', []);
		expect(get(voiceCallRecordingParticipants)['ch-1']).toBeUndefined();
		expect(get(voiceCallRecordingParticipants)['ch-2'].length).toBe(2);
	});

	test('events without a recorder id are ignored', () => {
		applyRemoteRecordingPresence({ active: true, scope: 'direct' });
		expect(get(directCallRecordingParticipants)).toEqual([]);
	});

	test('removeDirectRecordingParticipant drops exactly one peer', () => {
		applyRemoteRecordingPresence({ active: true, scope: 'direct', recorder: { userId: 'user-7' } });
		applyRemoteRecordingPresence({ active: true, scope: 'direct', recorder: { userId: 'user-8' } });
		removeDirectRecordingParticipant('user-7');
		expect(get(directCallRecordingParticipants).map((p) => p.userId)).toEqual(['user-8']);
	});
});

describe('the sign outside the call', () => {
	const ann = { userId: 'user-1', username: 'Ann' };
	const bob = { userId: 'user-2', username: 'Bob' };

	test('who records one of my calls, not somebody in a room I am not in', () => {
		const calls = [
			{ id: 'voice-a', channelId: 'a', kind: 'channel' as const },
			{ id: 'g', channelId: null, kind: 'group' as const }
		];
		expect(recordersIn(calls, [bob], { g: [ann] }, { a: [ann], elsewhere: [bob] })).toEqual([ann]);
		expect(recordersIn([...calls, { id: 'd', channelId: null, kind: 'direct' as const }], [bob], {}, {})).toEqual([bob]);
	});

	test('only leaves out the ones something on the screen names, for as long as it does', () => {
		const here = {} as HTMLElement;
		const call = namesRecorders(here, ['user-1']);
		const page = namesRecorders(here, ['user-1', 'user-2']);
		expect([...get(namedRecorders)]).toEqual(['user-1', 'user-2']);
		page.update(['user-1']);
		expect([...get(namedRecorders)]).toEqual(['user-1']);
		call.destroy();
		expect([...get(namedRecorders)]).toEqual(['user-1']);
		page.destroy();
		expect(get(namedRecorders).size).toBe(0);
	});

	test('a page says the sign is up only once it can show one', async () => {
		let up = false;
		const said = whenSignIsHere().then(() => (up = true));
		await new Promise((later) => setTimeout(later, 5));
		expect(up).toBe(false);
		const gone = signIsHere();
		await said;
		expect(up).toBe(true);
		gone();
		up = false;
		void whenSignIsHere().then(() => (up = true));
		await new Promise((later) => setTimeout(later, 5));
		expect(up).toBe(false);
	});
});

test('the server and the lock of a call say who records: the sign is up while one of them does, and neither takes back what the other says', () => {
	const names = () => get(directCallRecordingParticipants).map((one) => one.username);
	const server = (active: boolean) => applyRemoteRecordingPresence({ active, scope: 'direct', recorder: { userId: 'user-2', username: 'alice' } });
	const lock = (on: boolean) => recordsUnderLock({ userId: 'user-2', username: 'al' }, on);
	for (const [first, second] of [[server, lock], [lock, server]]) {
		server(true);
		lock(true);
		expect(names()).toEqual(['alice']);
		first(false);
		expect(names()).toEqual(['alice']);
		second(false);
		expect(names()).toEqual([]);
	}
	// The server says nothing at all about it.
	lock(true);
	expect(names()).toEqual(['al']);
	// The call is over: in the next one nothing of it counts any more.
	for (const [first, second] of [[server, lock], [lock, server]]) {
		first(true);
		removeDirectRecordingParticipant('user-2');
		expect(names()).toEqual([]);
		second(true);
		second(false);
		expect(names()).toEqual([]);
	}
});

test('the same in the call of a group: for this group alone, and only for who says so', () => {
	const ids = (channelId: string) => (get(groupCallRecordingParticipants)[channelId] ?? []).map((one) => one.userId);
	const server = (active: boolean, userId: string, ...channelIds: string[]) => applyRemoteRecordingPresence({ active, scope: 'group', channelIds, recorder: { userId } });
	recordsUnderLock({ userId: 'user-2' }, true, 'g');
	recordsUnderLock({ userId: 'user-2' }, true, 'g');
	server(true, 'user-3', 'g', 'h');
	server(true, 'user-2', 'h');
	expect([ids('g'), ids('h'), get(directCallRecordingParticipants)]).toEqual([['user-2', 'user-3'], ['user-3', 'user-2'], []]);
	// Coming into both, the server names nobody, and then it says that the one has stopped.
	keepRecorders('g', []);
	keepRecorders('h', []);
	server(false, 'user-2', 'g');
	expect([ids('g'), ids('h')]).toEqual([['user-2'], []]);
	recordsUnderLock({ userId: 'user-2' }, false, 'g');
	expect(get(groupCallRecordingParticipants)).toEqual({});
	// The line of who records drops for a moment: nothing comes through the lock, and the server goes on saying it.
	server(true, 'user-2', 'g');
	recordsUnderLock({ userId: 'user-2' }, true, 'g');
	recordsUnderLock({ userId: 'user-2' }, false, 'g');
	expect(ids('g')).toEqual(['user-2']);
	keepRecorders('g', ['user-2']);
	expect(ids('g')).toEqual(['user-2']);
	keepRecorders('g', []);
	expect(ids('g')).toEqual([]);
	// The call is over: in the next one the server's word counts again.
	recordsUnderLock({ userId: 'user-2' }, true, 'g');
	clearAllRecordingPresence();
	server(true, 'user-2', 'g');
	server(false, 'user-2', 'g');
	expect(ids('g')).toEqual([]);
});

test('that somebody records in a group is not said of the call of two with them', () => {
	recordsUnderLock({ userId: 'user-2', username: 'al' }, true, 'grp-1');
	for (const active of [true, false]) applyRemoteRecordingPresence({ active, scope: 'direct', recorder: { userId: 'user-2', username: 'al' } });
	expect([get(directCallRecordingParticipants), get(groupCallRecordingParticipants)['grp-1'].length]).toEqual([[], 1]);
});
