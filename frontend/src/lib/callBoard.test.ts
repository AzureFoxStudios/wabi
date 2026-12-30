import { afterEach, describe, expect, jest, mock, test } from 'bun:test';
import type { E2eeRoomStatus } from './e2ee';
import type { Channel } from './socket-types';

type Status = Partial<E2eeRoomStatus>;
/** What this device knew on an earlier day, and what the server says now. */
let known: Status | null = null, told: () => Promise<Status> = async () => ({ enabled: false });
mock.module('./e2ee', () => ({ storedE2eeRoomStatus: () => known, getE2eeRoomStatus: async (_: string, allowCached: boolean) => told().catch((error) => { if (allowCached && known) return known; throw error; }) }));
const { boardOfCall } = await import('./callBoard');
afterEach(() => { known = null; told = async () => ({ enabled: false }); });

const chat = { id: 'dm-user-1-user-2', name: 'Ben', type: 'dm', members: ['user-1', 'user-2'] };
const channels = [
	{ id: 'general', name: 'general', type: 'text' },
	{ id: 'dm-user-1-user-3', name: 'Cia', type: 'dm', members: ['user-1', 'user-3'] },
	chat
] as unknown as Channel[];
const direct = (id = 'user-2') => ({ id: `direct:${id}`, kind: 'direct', channelId: null }) as const;
const group = { id: 'group-7', kind: 'group', channelId: 'group-7' } as const;

describe('the whiteboard of a call', () => {
	test('is that of its voice room, group or private chat', async () => {
		expect(await boardOfCall({ id: 'round-table', kind: 'channel', channelId: 'round-table' }, channels)).toEqual({ channelId: 'round-table' });
		expect(await boardOfCall(group, channels)).toEqual({ channelId: 'group-7' });
		expect(await boardOfCall(direct(), channels)).toEqual({ channelId: chat.id });
	});

	test('does not exist without a private chat, and is not another one', async () => {
		expect(await boardOfCall(direct('user-9'), channels)).toEqual({ none: 'no-chat' });
		expect(await boardOfCall(null, channels)).toEqual({ none: 'unknown' });
	});

	test('does not exist where the server takes nothing readable, and it says whether that can be allowed', async () => {
		const answers: [Status, string][] = [
			[{ enabled: true, serverReadableAllowedByMe: true }, 'encrypted'], [{ enabled: false, pendingDefault: true }, 'not-readable'],
			[{ enabled: false, serverReadableSelected: true }, 'not-readable']
		];
		for (const [status, none] of answers) for (const call of [direct(), group]) {
			told = async () => status;
			expect(await boardOfCall(call, channels)).toEqual({ none } as never);
		}
		told = async () => ({ enabled: false, serverReadableSelected: true, serverReadableAllowedByMe: true });
		expect(await boardOfCall(direct(), channels)).toEqual({ channelId: chat.id });
	});

	test('takes a picture only when the server says yes now: the chat may have been encrypted since this device last asked', async () => {
		known = { enabled: false };
		told = async () => ({ enabled: true });
		expect(await boardOfCall(group, channels)).toEqual({ channelId: 'group-7' });
		expect(await boardOfCall(group, channels, true)).toEqual({ none: 'encrypted' });
		told = () => Promise.reject(new Error('offline'));
		expect(await boardOfCall(group, channels, true)).toEqual({ none: 'unknown' });
	});

	test('is not guessed when the server does not answer', async () => {
		told = () => new Promise(() => {});
		jest.useFakeTimers();
		try {
			const board = boardOfCall(group, channels);
			jest.advanceTimersByTime(12_000);
			expect(await board).toEqual({ none: 'unknown' });
		} finally { jest.useRealTimers(); }
	});
});
