import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, settle, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { groupMembership } = await import('./groupAccess');
const { unpinPanel } = await import('./layoutStoreRightPanel');
const { rightPanelMode } = await import('./layoutStoreStates');

/** Whether the screen of a call is open, and which call it was told to show (null: the one the person speaks in). */
const screen = () => [get(calling.channelCallPanelOpen), get(calling.channelCallPanelSessionId)];
const open = [true, null], folded = [false, null];
/** What slides in beside it: nothing may cover the pictures, or the buttons below them. */
const beside = () => get(rightPanelMode);
const panelFor = (video: boolean) => (video ? 'none' : 'peek');

const answers = (socket: FixtureSocket, video: boolean) => {
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video, routes: ['p2p'] });
	return calling.answerCall(socket as never, 'user-2', video);
};

afterEach(async () => {
	calling.channelCallPanelSessionId.set(null);
	unpinPanel();
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
});

describe('the screen of a call', () => {
	for (const video of [true, false]) {
		const [what, after] = video ? ['a video call opens it', open] : ['a call with voices only leaves it folded', folded];

		test(`${what}, for the person who answers`, async () => {
			await answers(connect(), video);
			expect([screen(), beside()]).toEqual([after, panelFor(video)]);
		});

		test(`${what}, for the person who calls, as soon as there is an answer`, async () => {
			await calling.startCall(connect() as never, 'user-2', video, { scope: 'dm', displayName: 'Ann' });
			expect([screen(), beside()]).toEqual([folded, panelFor(video)]);
			calling.beginEstablishedDirectCall();
			expect([screen(), beside()]).toEqual([after, panelFor(video)]);
		});

		test(`${what}, in a group, as soon as the call runs`, async () => {
			const socket = connect();
			groupMembership.beginConnection();
			const realm = groupMembership.realm()!;
			groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
			groupMembership.finishInit(realm);
			const starting = calling.startGroupCall(socket as never, 'group', 'Group', video);
			await settle();
			expect(screen()).toEqual(folded);
			socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
			await starting;
			expect([screen(), beside()]).toEqual([after, panelFor(video)]);
		});
	}

	test('a video call shows itself, not the voice room that was on the screen; the room is back after it', async () => {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		calling.toggleChannelCallPanelFor('room');
		await answers(socket, true);
		expect(screen()).toEqual(open);
		calling.endCall(socket as never);
		await settle();
		expect(screen()).toEqual(open);
	});

	test('a voice room that was folded stays folded after a call, and so does any after one that the person folded', async () => {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		for (const video of [true, false]) {
			await answers(socket, video);
			calling.endCall(socket as never);
			await settle();
			expect(screen()).toEqual(folded);
		}
		calling.toggleChannelCallPanelFor('room');
		await answers(socket, true);
		calling.dismissChannelCallPanel();
		calling.endCall(socket as never);
		await settle();
		expect(screen()).toEqual(folded);
	});
});
