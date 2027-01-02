import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, ME, settle, type FixtureSocket } from '../../test/callCoreFixture';

const { SocketManager } = await import('./socketConnectionCore');
const calling = await import('./calling');
const { voiceChannelMembers } = await import('./presenceStore');
const { callSessionManager } = await import('./callSessionManager');
const { disconnectWabidbCall } = await import('./callingWabidb');

const me = `user-${ME}`, ann = 'user-2';
/** One connection of somebody, as the server lists it. */
const over = (socketId: string, userId = ann, more: object = {}) =>
	({ socketId, userId, username: userId, isMuted: false, isDeafened: false, isListeningOnly: false, transmitMode: 'primary', profilePicture: null, ...more });

/** Connected to the server, which lists these in the voice room. */
function online(...inTheRoom: object[]): FixtureSocket {
	const socket = connect(), manager = new SocketManager() as any;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [], voiceState: { room: inTheRoom } });
	return socket;
}
/** In the voice room, where the server lists these connections beside the own one. */
async function room(...others: object[]): Promise<FixtureSocket> {
	const socket = online(...others);
	await calling.joinVoiceChannel(socket as never, 'room');
	lists(socket, ...others);
	calling.voiceChannelNotice.set(null);
	return socket;
}
const lists = (socket: FixtureSocket, ...others: object[]) => socket.receive('voice-channel-state', { channelId: 'room', members: [over(socket.id, me), ...others] });
function comes(socket: FixtureSocket, socketId: string): void {
	socket.receive('voice-channel-joined', { channelId: 'room', user: over(socketId) });
	socket.receive('voice-channel-user-joined', { channelId: 'room', userId: ann, socketId, username: ann });
}
async function leaves(socket: FixtureSocket, socketId: string, userId = ann): Promise<void> {
	socket.receive('voice-channel-left', { channelId: 'room', userId });
	socket.receive('voice-channel-user-left', { channelId: 'room', userId, socketId });
	await settle();
}
const entry = (userId = ann) => get(voiceChannelMembers).room.find((one) => one.userId === userId);
/** Who stands in the room's list, and who is in the call. The screens that draw them break when somebody is there twice. */
const people = () => [get(voiceChannelMembers).room, callSessionManager.get('room')!.participants].map((list) => list.map((one) => one.userId).sort());
const told = () => get(calling.voiceChannelNotice)?.text ?? null;

describe('one person with two connections in a voice room', () => {
	afterEach(async () => {
		calling.cleanupAllConnections();
		voiceChannelMembers.set({});
		await disconnectWabidbCall();
	});

	test('somebody whose network changed is there once, also when the server gives up the old connection', async () => {
		const socket = await room(over('old'), over('other', 'user-3'));
		comes(socket, 'new');
		lists(socket, over('old'), over('other', 'user-3'), over('new'));
		await settle();
		expect(people()).toEqual([[me, ann, 'user-3'], [me, ann, 'user-3']]);
		calling.voiceChannelNotice.set(null);
		await leaves(socket, 'old');
		expect([people(), told()]).toEqual([[[me, ann, 'user-3'], [me, ann, 'user-3']], null]);
		await leaves(socket, 'new');
		expect([people(), told()]).toEqual([[[me, 'user-3'], [me, 'user-3']], `${ann} left voice`]);
	});

	test('the same for the one whose network changed', async () => {
		const socket = await room(over('old', me));
		await leaves(socket, 'old', me);
		expect([people(), told()]).toEqual([[[me], [me]], null]);
	});

	test('with a phone and a computer they are muted only when both are, and stay until the last one leaves', async () => {
		const socket = await room(over('computer'));
		comes(socket, 'phone');
		lists(socket, over('computer'), over('phone', ann, { isMuted: true, isListeningOnly: true }));
		expect(entry()).toMatchObject({ socketId: 'phone', isMuted: false, isListeningOnly: false });
		// Staff mute the person, not a device.
		socket.receive('voice-user-muted', { channelId: 'room', userId: ann });
		expect(entry()).toMatchObject({ isMuted: true });
		lists(socket, over('computer'), over('phone', ann, { isMuted: true, isListeningOnly: true }));
		await leaves(socket, 'computer');
		expect(entry()).toMatchObject({ socketId: 'phone', isMuted: true, isListeningOnly: true });
		await leaves(socket, 'phone');
		expect(entry()).toBeUndefined();
	});

	test('a second device that comes and goes before the whole list is sent again', async () => {
		const socket = await room(over('computer', ann, { profilePicture: '/ann.webp' }));
		comes(socket, 'phone');
		await leaves(socket, 'phone');
		expect(entry()).toEqual(over('computer', ann, { profilePicture: '/ann.webp' }) as never);
	});

	test('a new connection, and the server names other rooms than before: nobody stands in one that is empty by now', () => {
		const socket = online(over('ann'));
		expect(entry()).toBeDefined();
		socket.receive('init', { channels: [], users: [], serverMembers: [], voiceState: { hall: [over('cat', 'user-3')] } });
		expect(Object.entries(get(voiceChannelMembers)).map(([id, who]) => [id, who.map(({ userId }) => userId)])).toEqual([['hall', ['user-3']]]);
	});

	test('joining fails here while the phone is in the room', async () => {
		const socket = online(over('phone', me));
		socket.refuses = 'channel:room';
		await expect(calling.joinVoiceChannel(socket as never, 'room')).rejects.toThrow();
		expect(entry(me)).toMatchObject({ socketId: 'phone' });
	});
});
