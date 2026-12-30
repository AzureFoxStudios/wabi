/**
 * The app's real connection, sending and waiting queue in bun:test, over a line that can be cut.
 * Import this before the modules it stands in for. Nothing leaves the process.
 */
import { mock } from 'bun:test';
import { get } from 'svelte/store';
import { FixtureSocket, ME, SERVER, settle } from './callCoreFixture';

export { ME, SERVER, settle };
Object.assign((globalThis as any).document.documentElement, { removeAttribute() {}, style: { setProperty() {}, removeProperty() {} } });

/** Every connection the app has opened, the newest last. */
export const sockets: FixtureSocket[] = [];
mock.module('socket.io-client', () => ({ io: () => {
	const socket = new FixtureSocket(`line-${sockets.length + 1}`);
	socket.connected = false;
	sockets.push(socket);
	return socket;
} }));

/** What the queue keeps on the device. It stays when the page is loaded again. */
export const kept = new Map<string, any>();
/** Set to make the device refuse to keep anything. */
export const device = { full: false };
mock.module('../src/lib/wabidb/queue/db', () => ({ QueueDB: class {
	async put(key: string, value: unknown) { await null; if (device.full) throw new Error('QuotaExceededError'); kept.set(key, structuredClone(value)); }
	async get(key: string) { return structuredClone(kept.get(key)); }
	async getAll() { await null; return [...kept.values()].map((value) => structuredClone(value)); }
	async getSize() { return kept.size; }
	async delete(key: string) { kept.delete(key); }
	async prune() { return 0; }
	async trimToSize() {}
	async updateAction(key: string, update: (current: any) => any) {
		await null;
		const next = kept.has(key) ? update(structuredClone(kept.get(key))) : null;
		if (next) kept.set(key, { ...next, key });
		return Boolean(next);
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
const { openWabiDB } = await import('../src/lib/wabidb');
export const { toasts } = await import('../src/lib/toast');

/** The rooms of this server, and the person's own account in it. */
export const ROOMS = [{ id: 'hall', type: 'text', name: 'hall' }, { id: 'attic', type: 'text', name: 'attic' }];
const ACCOUNT = { id: `user-${ME}`, dbUserId: ME, username: 'me', isRegistered: false };
/** A message of this person, as the server keeps it. */
export const mine = (id: string, text: string, more = {}) => ({ id, user: 'me', userId: ACCOUNT.id, senderStableId: ACCOUNT.id, text, type: 'text', timestamp: Date.now(), ...more }) as any;
export const rows = (room = 'hall') => get(channelMessages)[room] ?? [];
export const row = (id: string, room = 'hall') => rows(room).find((message) => message.id === id || message.clientMessageId === id);
/** What waits on the device, oldest first. */
export const waiting = () => [...kept.values()].filter(({ status }) => status === 'pending');
/** Everything the person was told, by toast. */
export const told = () => { const now = toasts.snapshot(); return [now.current, ...now.queued].flatMap((item) => (item ? [item.message] : [])); };

/** The server answers: the newest connection stands, and the app has its rooms. */
export async function arrive(): Promise<FixtureSocket> {
	const now = sockets.at(-1)!;
	now.connected = true;
	now.receive('connect');
	await settle();
	now.receive('init', { channels: ROOMS, users: [ACCOUNT], serverMembers: [ACCOUNT] });
	await settle();
	return now;
}
/** The page is open and connected, with these messages in the hall. */
export async function openPage(messages: any[] = []): Promise<FixtureSocket> {
	kept.clear(); device.full = false; toasts.clear(); sockets.length = 0;
	manager?.reconnect.cancelReconnect(); manager?.heartbeat.stop();
	await openWabiDB();
	manager = new SocketManager();
	connected.set(false); socket.set(null);
	channelMessages.set({ hall: messages });
	manager.connect('me');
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
