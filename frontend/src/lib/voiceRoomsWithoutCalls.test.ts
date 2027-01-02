import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, settle } from '../../test/callCoreFixture';

const heard: unknown[][] = [];
mock.module('./calling', () => ({
	handleVoiceParticipantJoined: (...who: unknown[]) => { heard.push(['came', ...who]); },
	handleVoiceParticipantLeft: (...who: unknown[]) => { heard.push(['left', ...who]); }
}));
const { SocketManager } = await import('./socketConnectionCore');
const { registerCallSocketOwner } = await import('./callSocketLifecycle');
const { voiceChannelMembers } = await import('./presenceStore');

test('the calling code is not loaded because somebody comes or goes in a voice room', async () => {
	const socket = connect(), manager = new SocketManager() as any;
	manager.socketInstance = socket;
	manager.bindStateEventListeners(socket);
	socket.receive('init', { channels: [], users: [], serverMembers: [], voiceState: {} });
	const inTheRoom = () => (get(voiceChannelMembers).room ?? []).map(({ userId }) => userId);
	const comes = async () => { socket.receive('voice-channel-joined', { channelId: 'room', user: { socketId: 'a', userId: 'user-2', username: 'ann' } }); await settle(); };
	const leaves = async () => { socket.receive('voice-channel-user-left', { channelId: 'room', userId: 'user-2', socketId: 'a' }); await settle(); };

	await comes();
	expect(inTheRoom()).toEqual(['user-2']);
	await leaves();
	expect([inTheRoom(), heard]).toEqual([[], []]);

	// Once it is here, it hears of everybody.
	const forget = registerCallSocketOwner({ disconnected() {}, initialized() {} });
	await comes();
	await leaves();
	expect(heard).toEqual([['came', 'user-2', 'ann', 'room'], ['left', 'user-2', 'room', undefined]]);
	forget();
});
