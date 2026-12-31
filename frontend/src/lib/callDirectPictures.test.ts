import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureTrack, cameras, connect, pass, settle, type FixtureSocket } from '../../test/callCoreFixture';

const told: string[] = [];
mock.module('./toast', () => ({ showToast: (message: string) => told.push(message), toast: () => {} }));
const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { currentCallRoute } = await import('./callRoute');
const { groupMembership } = await import('./groupAccess');
const { wabidbPictureTrouble } = await import('./pictureTrouble');
// The first call through the server loads these. Nothing can be loaded while the clock below stands still.
await Promise.all([import('./wabidbMediaRelay'), import('./wabidbVideoLane')]);

beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	FixturePeer.all = [];
	jest.useRealTimers();
});

const GOOD = { trip: 0.04, room: 3_000_000, madeUp: 0 }, WEAK = { trip: 2, room: 40_000, madeUp: 0 };
/** What the browser says about this connection from now on. Returns how often it was asked. */
function line(peer: FixturePeer, { trip, room, madeUp }: typeof GOOD): { asked: number } {
	const looks = { asked: 0 };
	let heard = 0, made = 0;
	peer.getStats = async () => {
		looks.asked++;
		heard += 48_000; made += 48_000 * madeUp;
		return new Map<string, object>([
			['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
			['pair', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: trip, availableOutgoingBitrate: room }],
			['voice', { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: heard, concealedSamples: made, packetsReceived: heard / 960 }]
		]) as never;
	};
	return looks;
}
/** A direct call that goes straight from device to device, on a good line. */
async function straight(socket: FixtureSocket, video = false): Promise<FixturePeer> {
	calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: video, routes: ['p2p', 'wabidb'] });
	await calling.answerCall(socket as never, 'user-2', video);
	await calling.handleCallOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '' });
	await settle();
	const peer = FixturePeer.all.at(-1)!;
	peer.becomes('connected');
	line(peer, GOOD);
	await pass(5);
	return peer;
}
/** A group call with the cameras on, and Ann in it: her picture comes through the server and over a connection of her own. */
async function inGroupWithAnn(socket: FixtureSocket): Promise<FixturePeer> {
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	const starting = calling.startGroupCall(socket as never, 'group', 'Group', true);
	await settle();
	socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
	await starting;
	await calling.handleGroupCallParticipantJoined(socket as never, { channelId: 'group', userId: 'user-2', username: 'Ann', stableUserId: 'user-2' });
	await settle();
	const peer = FixturePeer.all.at(-1)!, camera = new FixtureTrack('video') as unknown as MediaStreamTrack;
	(peer as unknown as RTCPeerConnection).ontrack!({ track: camera, streams: [new MediaStream([camera])] } as unknown as RTCTrackEvent);
	await calling.handleCallAnswer('user-2', { type: 'answer', sdp: '', keepsConnection: true, camera: true }, 'group');
	peer.becomes('connected');
	line(peer, GOOD);
	await pass(5);
	return peer;
}
const pictureOf = (peer: FixturePeer) => peer.getSenders().find((sender) => sender.track?.kind === 'video')!;
const goesOut = (peer: FixturePeer) => pictureOf(peer).getParameters().encodings[0].active !== false;

test('a shared screen that is held back goes on when the call moves to the server', async () => {
	const socket = connect(), peer = await straight(socket);
	await calling.startScreenShare(socket as never);
	await calling.createScreenShareOffer(socket as never, 'user-2');
	const screen = FixturePeer.all.at(-1)!;
	line(peer, WEAK);
	await pass(10);
	expect(goesOut(screen)).toBe(false);
	peer.becomes('failed');
	await pass(2);
	expect([get(currentCallRoute), goesOut(screen)]).toEqual(['server', true]);
});

test('a camera that is held back stays held back when the phone turns it around, and the other one comes when the line is good', async () => {
	const usual = cameras.splice(0, cameras.length, { deviceId: 'front', label: 'Front', facing: 'user' }, { deviceId: 'back', label: 'Back', facing: 'environment' });
	const peer = await straight(connect(), true);
	line(peer, WEAK);
	await pass(10);
	const now = () => [pictureOf(peer).track.label, goesOut(peer)];
	expect(now()).toEqual(['Front', false]);
	await calling.turnCamera();
	await pass(5);
	expect(now()).toEqual(['Back', false]);
	line(peer, GOOD);
	await pass(100);
	expect(now()).toEqual(['Back', true]);
	cameras.splice(0, cameras.length, ...usual);
});

test('whoever hangs up while the camera is being held back reads nothing about it in the next call', async () => {
	const socket = connect(), peer = await straight(socket, true);
	let goOn = () => {};
	pictureOf(peer).setParameters = () => new Promise<void>((resolve) => { goOn = resolve; });
	line(peer, WEAK);
	await pass(10);
	calling.endCall(socket as never);
	goOn();
	await settle();
	expect(get(wabidbPictureTrouble).size).toBe(0);
});

test('signed out in the middle of it: no word about a picture stays for the next call', async () => {
	line(await straight(connect(), true), WEAK);
	await pass(10);
	expect(get(wabidbPictureTrouble).size).toBe(1);
	calling.cleanupAllConnections();
	expect(get(wabidbPictureTrouble).size).toBe(0);
});

test('a look at the line that the browser never answers is not the last one', async () => {
	const peer = await straight(connect(), true);
	pictureOf(peer).setParameters = () => new Promise<void>(() => {});
	const looks = line(peer, WEAK);
	await pass(5);
	const before = looks.asked;
	await pass(15);
	expect(looks.asked).toBeGreaterThan(before);
});

test('while the words of the other one come in pieces for minutes the person is told once that the picture is off', async () => {
	const peer = await straight(connect(), true);
	await pass(61); // since the call before this one
	told.length = 0;
	line(peer, { ...GOOD, madeUp: 0.8 });
	await pass(200);
	expect(told).toHaveLength(1);
});

test('a direct call taken in a voice room is looked at every second, like any other', async () => {
	const socket = connect();
	await calling.joinVoiceChannel(socket as never, 'room');
	await pass(2);
	const looks = line(await straight(socket), GOOD);
	await pass(10);
	expect(looks.asked).toBeGreaterThan(8);
	calling.endCall(socket as never);
});

test('in a group nobody reads that a picture is off because one of its two ways is too weak: it comes through the server', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	const isDown = () => get(calling.activeCalls).map((call) => call.isDown);
	const says = (heldBack: ('camera' | 'screen')[]) => calling.handleCallOffer(socket as never, 'user-2', 'Ann',
		{ type: 'offer', sdp: '', keepsConnection: true, camera: true, heldBack, word: { wantsOffer: false, newPath: false } }, 'group');
	expect([goesOut(ann), isDown()]).toEqual([true, [false]]);
	await pass(61); // since the test before this one
	told.length = 0;
	line(ann, WEAK);
	await pass(10);
	await says(['camera', 'screen']);
	expect([goesOut(ann), isDown(), get(wabidbPictureTrouble).size, told]).toEqual([false, [true], 0, []]);
	await says([]);
	expect(isDown()).toEqual([false]);
});
