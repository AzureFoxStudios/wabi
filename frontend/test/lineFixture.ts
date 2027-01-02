/**
 * The app's real connection, sending and waiting queue in bun:test, over a line that can be cut.
 * Import this before the modules it stands in for. Nothing leaves the process.
 */
import { mock } from 'bun:test';
import { get } from 'svelte/store';
import { FixtureSocket, ME, SERVER, settle } from './callCoreFixture';

export { ME, SERVER, settle };
Object.assign((globalThis as any).document.documentElement, { removeAttribute() {}, style: { setProperty() {}, removeProperty() {} } });

/** The message whose end is drawn on the screen, and whether something lies over it. */
export const drawn = { id: '', covered: false };
const drawnRow = { getBoundingClientRect: () => ({ left: 0, right: 100, bottom: 50 }), contains: (there: unknown) => there === drawnRow };
Object.assign((globalThis as any).document, {
	querySelectorAll: (which: string) => drawn.id && which === `[data-message-id="${drawn.id}"]` ? [drawnRow] : [],
	elementFromPoint: () => drawn.covered ? null : drawnRow
});

/** What carries a connection: it begins with polling and changes to a websocket. `says`: one of the library's own events. */
class Engine {
	readyState = 'open';
	private listeners: Record<string, ((data?: any) => void)[]> = {};
	constructor(public options: { upgrade?: boolean } = {}) {}
	on(event: string, listener: (data?: any) => void) { (this.listeners[event] ??= []).push(listener); return this; }
	says(event: string, data?: any) { for (const listener of this.listeners[event] ?? []) listener(data); }
}
export const engineOf = (line: FixtureSocket) => (line.io as unknown as { engine: Engine }).engine;
/** Every connection the app has opened, the newest last. */
export const sockets: FixtureSocket[] = [];
mock.module('socket.io-client', () => ({ io: (uri: string, options: { upgrade?: boolean }) => {
	const socket = new FixtureSocket(`line-${sockets.length + 1}`);
	Object.assign(socket.io, { engine: new Engine(options) });
	socket.connected = false;
	sockets.push(socket);
	return socket;
} }));

/** What the queue keeps on the device. It stays when the page is loaded again. */
export const kept = new Map<string, any>();
/** `full`: the device refuses to keep anything more. `during`: what happens while it is writing a change. `slow`: until then nothing new is written. `late`: it is written, and until then the page does not hear of it. `stuck`: nobody gets at this one. */
export const device = { full: false, during: null as (() => void) | null, slow: null as Promise<void> | null, late: null as Promise<void> | null, stuck: null as string | null };
const reaches = (key: string) => { if (device.stuck === key) throw new Error('UnknownError'); };
mock.module('../src/lib/wabidb/queue/db', () => ({ QueueDB: class {
	async put(key: string, value: unknown) { await device.slow; if (device.full) throw new Error('QuotaExceededError'); kept.set(key, structuredClone(value)); await device.late; }
	async get(key: string) { reaches(key); return structuredClone(kept.get(key)); }
	async getAll() { await null; return [...kept.values()].map((value) => structuredClone(value)); }
	async getSize() { return kept.size; }
	async delete(key: string) { kept.delete(key); }
	async prune() { return 0; }
	async trimToSize() {}
	async updateAction(key: string, update: (current: any) => any) {
		await null;
		device.during?.();
		reaches(key);
		const next = kept.has(key) ? update(structuredClone(kept.get(key))) : null;
		if (next && device.full) throw new Error('QuotaExceededError');
		if (next) kept.set(key, { ...next, key });
		return Boolean(next);
	}
	async takeAction(key: string, expected: (current: any) => boolean) {
		await null;
		reaches(key);
		const there = structuredClone(kept.get(key));
		if (!there || !expected(there)) return null;
		kept.delete(key);
		return there;
	}
} }));

const state = await import('../src/lib/socketConnectionState');
const { connected, socket } = state;
let manager: any = null;
mock.module('../src/lib/socketConnection', () => ({
	...state, getSocket: () => manager?.socketInstance ?? null, socketManager: null,
	initSocket: () => null, disconnect: () => manager.disconnect(), getConnectionState: () => get(state.connectionState)
}));
const { SocketManager } = await import('../src/lib/socketConnectionCore');
export const { channelMessages } = await import('../src/lib/messageStore');
const { getWabiDB, openWabiDB } = await import('../src/lib/wabidb');
const { startUnsentMessages } = await import('../src/lib/unsentNotice');
const { _forgetEdits } = await import('../src/lib/messageEdits');
export const { toasts } = await import('../src/lib/toast');

/** The rooms of this server, and the person's own account in it. The server says that a room keeps its messages for good, unless its row here says something else. */
export const ROOMS: any[] = [{ id: 'hall', type: 'text', name: 'hall' }, { id: 'attic', type: 'text', name: 'attic' }];
const ACCOUNT = { id: `user-${ME}`, dbUserId: ME, username: 'me', isRegistered: false };
/** A message of this person, as the server keeps it. */
export const mine = (id: string, text: string, more = {}) => ({ id, user: 'me', userId: ACCOUNT.id, senderStableId: ACCOUNT.id, text, type: 'text', timestamp: Date.now(), ...more }) as any;
export const rows = (room = 'hall') => get(channelMessages)[room] ?? [];
export const row = (id: string, room = 'hall') => rows(room).find((message) => message.id === id || message.clientMessageId === id);
/** What waits on the device, oldest first. */
export const waiting = () => [...kept.values()].filter(({ status }) => status === 'pending');
/** A moment passes on the clock, for what is due at once and for what that sets going. In turns, so that a slow machine gets as far as a fast one. */
export const moment = async (ms = 6) => {
	for (let turn = 0; turn < 3; turn++) { await new Promise((resolve) => setTimeout(resolve, Math.ceil(ms / 3))); await settle(); }
};
/** Until it is so. */
export async function until(so: () => boolean): Promise<void> { for (let left = 400; left && !so(); left--) await moment(); }
/** Everything the person was told, by toast. */
export const told = () => { const now = toasts.snapshot(); return [now.current, ...now.queued].flatMap((item) => (item ? [item.message] : [])); };

/** `run`: this server posts a message only once, however often it comes, and goes by this name until it is started anew. Without one it is an older server. */
export const server = { run: undefined as string | undefined };
/** The newest connection stands. The server has not said anything yet. */
export async function reach(): Promise<FixtureSocket> {
	const now = sockets.at(-1)!;
	now.connected = true;
	now.receive('connect');
	await settle();
	return now;
}
/** The server says what it can do, and the app has its rooms. */
export async function greet(now: FixtureSocket): Promise<FixtureSocket> {
	now.receive('init', { channels: ROOMS.map((room) => ({ autoDeleteAfter: null, ...room })), users: [ACCOUNT], serverMembers: [ACCOUNT], ...(server.run && { knowsRepeats: server.run }) });
	await settle();
	return now;
}
/** The server answers. */
export const arrive = async (): Promise<FixtureSocket> => greet(await reach());
let unfollow = () => {};
/** The page is loaded, or loaded again: it remembers nothing but what the device keeps, and no server has answered yet. */
export async function load(rooms: Record<string, any[]> = {}): Promise<void> {
	unfollow(); _forgetEdits(); toasts.clear(); sockets.length = 0; device.during = device.slow = device.late = device.stuck = null;
	manager?.reconnect.cancelReconnect(); manager?.heartbeat.stop();
	// What was only in the memory of the page before is gone with it.
	for (const held of ['unwritten', 'beneath']) (getWabiDB() as any)?.queue[held].clear();
	await openWabiDB();
	manager = new SocketManager();
	connected.set(false); socket.set(null);
	channelMessages.set(rooms);
	unfollow = startUnsentMessages();
	manager.connect('me');
	await settle();
}
/** The page is open and connected, with these messages in the hall. */
export async function openPage(messages: any[] = []): Promise<FixtureSocket> {
	kept.clear(); device.full = false;
	await load({ hall: messages });
	return arrive();
}
/** The browser notices that the line is gone, and the app will try again later. */
export async function lose(now = sockets.at(-1)!): Promise<void> {
	now.connected = false;
	now.receive('disconnect', 'transport close');
	await settle();
}
/** Between two attempts there is no socket at all. */
export async function silence(): Promise<void> { manager.destroySocket(); connected.set(false); await settle(); }
/** The next attempt reaches the server. */
export async function back(): Promise<FixtureSocket> {
	manager.reconnect.cancelReconnect();
	await manager.retryConnection();
	return arrive();
}
/** The person signs out, or the page that wants no connection takes over. */
export const hangUp = () => manager.disconnect();
