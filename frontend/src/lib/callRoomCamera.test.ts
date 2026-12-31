/** The camera that is on in a voice room, and a call taken from it: one of the two has it, as with the microphone. */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, connect, liveTracks, settle, tracks, type FixtureSocket } from '../../test/callCoreFixture';
import { picturesOverTheServer } from '../../test/picturesOverTheServer';

afterAll(picturesOverTheServer());

const calling = await import('./calling_impl_core');
const { setLivekitChannelid, setLivekitRoom } = await import('./callingLivekit');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { groupMembership } = await import('./groupAccess');

let socket: FixtureSocket;
const direct = (primary: 'wabidb' | 'p2p') => async (video: boolean) => {
	await calling.startCall(socket as never, 'user-2', video, { scope: 'dm', displayName: 'Ann' });
	calling.beginEstablishedDirectCall();
	await calling.createCallOffer(socket as never, 'user-2', 'Ann', { plan: { primary, fallback: null } });
};
const ways: Record<string, (video: boolean) => Promise<unknown>> = {
	'a call I make over the server': direct('wabidb'),
	'a call I make straight to the other one': direct('p2p'),
	'a call I answer': (video) => {
		calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video, routes: ['wabidb'] });
		return calling.answerCall(socket as never, 'user-2', video);
	},
	'a group call': async (video) => {
		const starting = calling.startGroupCall(socket as never, 'group', 'Group', video);
		await settle();
		socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
		await starting;
	}
};
/** The own camera that is shown in the room: a copy of the one that was opened. */
let shownInRoom: (typeof tracks)[number];

beforeEach(async () => {
	socket = connect();
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	await calling.joinVoiceChannel(socket as never, 'room');
	await calling.toggleVideo(socket as never);
	expect([liveTracks('video'), get(calling.isVideoOff)]).toEqual([2, false]);
	shownInRoom = tracks.filter(({ kind }) => kind === 'video').at(-1)!;
});
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	FixturePeer.all.length = 0;
});

test.each(Object.keys(ways))('%s without a picture: the camera goes off', async (which) => {
	await ways[which](false);
	await settle();
	expect([liveTracks('video'), get(calling.isVideoOff)]).toEqual([0, true]);
});

test.each(Object.keys(ways))('%s with a picture: it is the camera of the call now, and goes off with it', async (which) => {
	await ways[which](true);
	await settle();
	expect([shownInRoom.readyState, liveTracks('video') > 0, get(calling.isVideoOff)]).toEqual(['ended', true, false]);
	calling.endCall(socket as never);
	await settle();
	expect([liveTracks('video'), get(calling.isVideoOff)]).toEqual([0, true]);
});

test('a call that could not be answered: the camera is off, and the button says so', async () => {
	socket.refuses = 'dm:user-1:user-2';
	await expect(ways['a call I answer'](true)).rejects.toThrow();
	expect([liveTracks('video'), get(calling.isVideoOff)]).toEqual([0, true]);
});

test('who leaves the room and goes on listening to another one has no camera on any more', async () => {
	await calling.joinVoiceChannel(socket as never, 'another');
	await calling.leaveVoiceChannel(socket as never, 'room');
	expect([liveTracks('video'), get(calling.isVideoOff)]).toEqual([0, true]);
});

test('who leaves the room during a call keeps the camera of the call', async () => {
	await ways['a call I make over the server'](true);
	await calling.leaveVoiceChannel(socket as never, 'room');
	expect([liveTracks('video') > 0, get(calling.isVideoOff)]).toEqual([true, false]);
});

test('in a room that LiveKit carries, it goes off there too', async () => {
	const switched: boolean[] = [];
	setLivekitRoom({ localParticipant: { setCameraEnabled: async (on: boolean) => { switched.push(on); }, setMicrophoneEnabled: async () => {} }, disconnect: async () => {}, removeAllListeners() {} } as never);
	setLivekitChannelid('room');
	calling.sfuMediaActive.set(true);
	await ways['a call I make over the server'](false);
	expect(switched).toEqual([false]);
});
