import { describe, expect, mock, test } from 'bun:test';

// Somebody opens a whiteboard room for the first time. The app joins the room over HTTP and opens
// the board over the live connection; the server refuses the board ("No channel membership") to
// whoever has not joined yet. So the board waits for the answer to the join, and only for that.

const sent: Array<[string, { boardId: string }]> = [];
const socket = { emit: (event: string, payload: { boardId: string }) => void sent.push([event, payload]), on() {}, off() {} };
const store = (value: unknown) => ({ subscribe: (run: (value: unknown) => void) => { run(value); return () => {}; } });
mock.module('$lib/socket-manager', () => ({ getSocket: () => socket, socket: store(socket), connected: store(true) }));
mock.module('$lib/tauri-platform', () => ({ isTauriRuntime: () => false }));
let answer: () => void = () => {};
let joins = 0;
mock.module('$lib/api/channelAccess', async () => {
	const { createChannelMembership } = await import('../channelMembership');
	const access = createChannelMembership({ server: () => 'https://wabi.test', token: () => 'token',
		fetch: () => { joins += 1; return new Promise((resolve) => { answer = () => resolve(Response.json({ joined: true, channelId: 'ch_1' })); }); } });
	return { channelJoinSettled: access.settled, ensureChannelMembership: access.ensure };
});
const { joinWhiteboardChannel, leaveWhiteboard } = await import('./boardSocket');
const { ensureChannelMembership } = await import('$lib/api/channelAccess');
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const opened = () => sent.filter(([event]) => event === 'whiteboard:join').map(([, payload]) => payload.boardId);

describe('opening the board of a room that is being joined', () => {
	test('waits for the join, joins nothing itself, and opens at once when there is none', async () => {
		const joining = ensureChannelMembership('ch_1');
		joinWhiteboardChannel('ch_1');
		await tick();
		expect(opened()).toEqual([]);
		answer();
		await joining;
		await tick();
		expect(opened()).toEqual(['channel:ch_1']);
		joinWhiteboardChannel('ch_2');
		await tick();
		expect(opened()).toEqual(['channel:ch_1', 'channel:ch_2']);
		expect(joins).toBe(1);
	});

	test('a board that was left meanwhile is not opened', async () => {
		leaveWhiteboard('channel:ch_1');
		sent.length = 0;
		const joining = ensureChannelMembership('ch_1');
		joinWhiteboardChannel('ch_1');
		leaveWhiteboard('channel:ch_1');
		answer();
		await joining;
		await tick();
		expect(opened()).toEqual([]);
	});
});
