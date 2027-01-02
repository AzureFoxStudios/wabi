import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureTrack, connect, pass, settle, type FixtureSocket } from '../../test/callCoreFixture';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { callRoute, currentCallRoute, lastCallRoute } = await import('./callRoute');
const { groupMembership } = await import('./groupAccess');
// The first call through the server loads these. Nothing can be loaded while the clock below stands still.
await Promise.all([import('./wabidbMediaRelay'), import('./wabidbVideoLane')]);

beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	FixturePeer.all = [];
	jest.useRealTimers();
});

/** The browser says that it uses this pair of addresses now, and the app has looked. */
async function uses(peer: FixturePeer, mine: string, theirs: string): Promise<void> {
	peer.getStats = async () => new Map<string, object>([
		['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
		['pair', { type: 'candidate-pair', state: 'succeeded', localCandidateId: 'mine', remoteCandidateId: 'theirs' }],
		['mine', { type: 'local-candidate', candidateType: mine }],
		['theirs', { type: 'remote-candidate', candidateType: theirs }]
	]) as never;
	await pass(2);
}

/** A direct call that both sides agreed to try from device to device first, with its connection still to come. */
async function answered(socket: FixtureSocket): Promise<FixturePeer> {
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: false, routes: ['p2p', 'wabidb'] });
	await calling.answerCall(socket as never, 'user-2');
	await calling.handleCallOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '' });
	await settle();
	return FixturePeer.all.at(-1)!;
}

describe('which way a call goes', () => {
	test('a direct call: nothing until it is known, then the way it has now', async () => {
		const peer = await answered(connect());
		await uses(peer, 'host', 'host'); // a pair works, the connection is not up yet
		expect(get(currentCallRoute)).toBeNull();
		peer.getStats = async () => new Map();
		peer.becomes('connected');
		await pass(2);
		expect(get(currentCallRoute)).toBeNull();
		await uses(peer, 'srflx', 'host');
		expect(get(currentCallRoute)).toBe('straight');
		await uses(peer, 'srflx', 'relay');
		expect(get(currentCallRoute)).toBe('helper');
	});

	test('the direct way is lost: the call goes on through the server', async () => {
		const peer = await answered(connect());
		peer.becomes('connected');
		await uses(peer, 'host', 'host');
		peer.becomes('failed');
		await pass(2);
		expect(get(currentCallRoute)).toBe('server');
	});

	test('a room heard beside a direct call changes nothing', async () => {
		const socket = connect(), peer = await answered(socket);
		peer.becomes('connected');
		await uses(peer, 'host', 'host');
		await calling.joinVoiceChannel(socket as never, 'room', { listenOnly: true });
		await pass(2);
		expect(get(currentCallRoute)).toBe('straight');
	});

	test('a direct call taken in a voice room: its own way, and after it the way of the room again', async () => {
		const socket = connect();
		await calling.joinVoiceChannel(socket as never, 'room');
		await pass(2);
		expect(get(currentCallRoute)).toBe('server');
		const peer = await answered(socket);
		await pass(2);
		expect(get(currentCallRoute)).toBeNull();
		peer.becomes('connected');
		await uses(peer, 'host', 'host');
		expect(get(currentCallRoute)).toBe('straight');
		calling.endCall(socket as never);
		await pass(2);
		expect(get(currentCallRoute)).toBe('server');
	});

	test('after a call Settings still knows its way', async () => {
		const socket = connect(), peer = await answered(socket);
		peer.becomes('connected');
		await uses(peer, 'relay', 'host');
		calling.endCall(socket as never);
		await pass(2);
		expect([get(currentCallRoute), get(lastCallRoute)]).toEqual([null, 'helper']);
	});

	test('what comes straight from the other computer counts only while that way stands', async () => {
		const peer = await answered(connect()), camera = new FixtureTrack('video') as unknown as MediaStreamTrack;
		(peer as unknown as RTCPeerConnection).ontrack!({ track: camera, streams: [new MediaStream([camera])] } as unknown as RTCTrackEvent);
		const isDown = () => get(calling.activeCalls).map((call) => call.isDown);
		expect(isDown()).toEqual([true]); // the picture is agreed on, nothing has arrived
		peer.becomes('connected');
		expect(isDown()).toEqual([false]);
		peer.becomes('disconnected');
		expect(isDown()).toEqual([true]);
		peer.becomes('connected');
		expect(isDown()).toEqual([false]);
	});

	test('somebody of a group comes back before the server noticed that they were gone: their old way no longer counts', async () => {
		const socket = connect(), camera = new FixtureTrack('video') as unknown as MediaStreamTrack;
		groupMembership.beginConnection();
		const realm = groupMembership.realm()!;
		groupMembership.apply({ id: 'team', name: 'Team', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
		groupMembership.finishInit(realm);
		const joins = () => calling.createCallOffer(socket as never, 'user-2', 'Ann', { channelId: 'team', forceTransport: 'p2p' });
		const isDown = () => get(calling.activeCalls).map((call) => call.isDown);
		await joins();
		const first = FixturePeer.all.at(-1)!;
		(first as unknown as RTCPeerConnection).ontrack!({ track: camera, streams: [new MediaStream([camera])] } as unknown as RTCTrackEvent);
		first.becomes('connected');
		expect(isDown()).toEqual([false]);
		await joins(); // nothing has come over the new one, and nothing comes over the old one any more
		expect(FixturePeer.all.at(-1)).not.toBe(first);
		expect(isDown()).toEqual([true]);
	});

	test('a media server is named whatever a direct connection beside it says', () => {
		expect(callRoute('sfu', { throughHelper: false })).toBe('media-server');
	});
});
