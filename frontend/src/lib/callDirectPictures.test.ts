import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureTrack, cameras, connect, microphones, pass, settle, speak, type FixtureSocket } from '../../test/callCoreFixture';
import type { CallDescription } from './callNegotiation';

const told: string[] = [];
mock.module('./toast', () => ({ showToast: (message: string) => told.push(message), toast: () => {} }));
const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { currentCallRoute } = await import('./callRoute');
const { groupMembership } = await import('./groupAccess');
const { wabidbPictureTrouble } = await import('./pictureTrouble');
const { microphoneOf } = await import('./peerMicrophone');
const { VoiceRoom, voiceRoom } = await import('./thinVoice');
// The first call through the server loads these. Nothing can be loaded while the clock below stands still.
const [{ WabidbMediaRelay }] = await Promise.all([import('./wabidbMediaRelay'), import('./wabidbVideoLane'), import('./socketConnection')]);

beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
	calling.cleanupAllConnections();
	await disconnectWabidbCall();
	clearInterval(beat);
	FixturePeer.all = [];
	Object.assign(voiceRoom, new VoiceRoom()); // one for the whole page
	jest.useRealTimers();
});

const GOOD = { trip: 0.04, room: 3_000_000, madeUp: 0, lost: 0, target: 64_000 }, WEAK = { ...GOOD, trip: 2, room: 40_000 };
const counts = new WeakMap<FixturePeer, { heard: number; made: number; packets: number; bytes: number }>();
/** What the browser says about this connection from now on. `voice`: whether one comes. Returns how often it was asked. */
function line(peer: FixturePeer, { trip, room, madeUp, lost, target }: typeof GOOD, voice = true): { asked: number } {
	const looks = { asked: 0 }, count = counts.get(peer) ?? { heard: 0, made: 0, packets: 0, bytes: 0 };
	counts.set(peer, count);
	peer.getStats = async () => {
		looks.asked++;
		count.heard += 48_000; count.made += 48_000 * madeUp; count.bytes += target / 8;
		if (voice) count.packets += 50;
		return new Map<string, object>([
			['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
			['pair', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: trip, availableOutgoingBitrate: room }],
			['own', { type: 'outbound-rtp', kind: 'audio', targetBitrate: target, bytesSent: count.bytes }],
			['there', { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: lost }],
			['voice', { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: count.heard, concealedSamples: count.made, packetsReceived: count.packets }]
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
/** What comes of Ann through the server every second: something that says what her line has room for, or nothing. */
let hers: 'thin' | 'full' | null = null, beat: ReturnType<typeof setInterval>;
/** A group call with the cameras on, and Ann in it: her picture comes through the server and over a connection of her own. */
async function inGroupWithAnn(socket: FixtureSocket, voice: typeof hers = 'full'): Promise<FixturePeer> {
	hers = voice;
	beat = setInterval(() => hers && socket.receive('wabidb-media',
		{ sessionId: socket.all('join-wabidb-call')[0].sessionId, userId: 'user-2', senderSocket: 'ann', kind: 'video', seq: 0, payload: '', ended: true, voice: hers }), 1_000);
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2', 'user-3'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	const starting = calling.startGroupCall(socket as never, 'group', 'Group', true);
	await settle();
	socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
	await starting;
	const peer = await joins(socket, 'user-2', 'Ann');
	await pass(5);
	speak();
	return peer;
}
/** Somebody comes into the group with the camera on, and their own connection stands. */
async function joins(socket: FixtureSocket, userId: string, username: string): Promise<FixturePeer> {
	await calling.handleGroupCallParticipantJoined(socket as never, { channelId: 'group', userId, username, stableUserId: userId });
	await settle();
	const peer = FixturePeer.all.at(-1)!, camera = new FixtureTrack('video') as unknown as MediaStreamTrack;
	(peer as unknown as RTCPeerConnection).ontrack!({ track: camera, streams: [new MediaStream([camera])] } as unknown as RTCTrackEvent);
	await calling.handleCallAnswer(userId, { type: 'answer', sdp: '', keepsConnection: true, camera: true }, 'group');
	peer.becomes('connected');
	line(peer, GOOD);
	return peer;
}
/** What Ann's app says in the group. `hearsYou`: whether she hears this person through the server; an older one leaves it out. */
const annSays = (socket: FixtureSocket, more: Partial<CallDescription>) => calling.handleCallOffer(socket as never, 'user-2', 'Ann',
	{ type: 'offer', sdp: '', keepsConnection: true, camera: true, ...more, word: { wantsOffer: false, newPath: false } }, 'group').then(settle);
/** So many seconds in which this person speaks. */
const talk = async (seconds: number) => { for (let second = 0; second < seconds; second++) { speak(); await pass(1); } };
/** What of the microphone goes out over this connection: nothing while it rests. */
const voiceTo = (peer: FixturePeer) => microphoneOf(peer as never)!.track;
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
	await pass(70); // since the call before this one
	told.length = 0;
	line(peer, { ...GOOD, madeUp: 0.8 });
	await pass(200);
	expect(told).toHaveLength(1);
});

test('a voice that was away for a while and comes back in the middle of a second is no weak line', async () => {
	const peer = await straight(connect(), true);
	line(peer, { ...GOOD, madeUp: 1 }, false);
	await pass(10);
	line(peer, { ...GOOD, madeUp: 0.7 });
	await pass(1);
	line(peer, GOOD);
	await pass(3);
	expect(goesOut(peer)).toBe(true);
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
	expect([goesOut(ann), isDown()]).toEqual([true, [false]]);
	await pass(61); // since the test before this one
	told.length = 0;
	line(ann, WEAK);
	await pass(10);
	await annSays(socket, { heldBack: ['camera', 'screen'] });
	expect([goesOut(ann), isDown(), get(wabidbPictureTrouble).size, told]).toEqual([false, [true], 0, []]);
	await annSays(socket, {});
	expect(isDown()).toEqual([false]);
});

test('in a group the own voice goes straight only to somebody who does not hear it through the server, and never while muted', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	expect(voiceTo(ann)).toMatchObject({ enabled: true }); // her app is an older one and does not say
	await annSays(socket, { hearsYou: true });
	expect(voiceTo(ann)).toBeNull();
	await annSays(socket, { hearsYou: false });
	expect(voiceTo(ann)).toMatchObject({ enabled: true });
	calling.toggleMute();
	await settle();
	expect(voiceTo(ann)).toBeNull();
	calling.toggleMute();
	await settle();
	expect(voiceTo(ann)).toMatchObject({ enabled: true });

	// The sound of this page stands still, so nothing goes out through the server.
	await annSays(socket, { hearsYou: true });
	await pass(4);
	expect(voiceTo(ann)).toMatchObject({ enabled: true });
	speak();
	await pass(1);
	expect(voiceTo(ann)).toBeNull();

	// Her connection begins anew, and she says so at once.
	calling.removeCall('user-2');
	await calling.handleCallOffer(socket as never, 'user-2', 'Ann', { type: 'offer', sdp: '', keepsConnection: true, camera: false, hearsYou: true }, 'group');
	await settle();
	expect([FixturePeer.all.length, voiceTo(FixturePeer.all.at(-1)!)]).toEqual([2, null]);
});

test('another microphone that is picked while the voice rests is the one that goes out when it is needed', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket), [before] = microphones;
	await annSays(socket, { hearsYou: true });
	microphones[0] = { deviceId: 'other', label: 'Other microphone' };
	await calling.applyCurrentAudioProcessingToLocalTrack();
	await settle();
	microphones[0] = before;
	expect(voiceTo(ann)).toBeNull();
	await annSays(socket, { hearsYou: false });
	expect(voiceTo(ann)).toMatchObject({ label: 'Other microphone', enabled: true, readyState: 'live' });
});

test('in a group Ann is told once that she is heard through the server, and once that she no longer is', async () => {
	const hears = spyOn(WabidbMediaRelay.prototype, 'hears').mockReturnValue(false);
	const socket = connect();
	await inGroupWithAnn(socket);
	const told = () => socket.all('call-offer').map(({ offer }) => offer.hearsYou);
	expect(told()).toEqual([false]);
	hears.mockReturnValue(true);
	await pass(5);
	expect(told()).toEqual([false, true]);
	hears.mockReturnValue(false);
	await pass(5);
	expect(told()).toEqual([false, true, false]);
	hears.mockRestore();
});

test('in a group a word that got lost is said again while her voice goes on coming straight', async () => {
	const hears = spyOn(WabidbMediaRelay.prototype, 'hears').mockReturnValue(true);
	const socket = connect(), ann = await inGroupWithAnn(socket);
	const told = () => socket.all('call-offer').filter(({ offer }) => offer.hearsYou).length;
	await pass(20);
	expect(told()).toBe(1); // her app is an older one, as far as anybody knows: that goes on with its voice
	await annSays(socket, { hearsYou: false });
	await pass(20);
	expect(told()).toBeWithin(3, 5);
	line(ann, GOOD, false);
	const before = (await pass(5), told());
	await pass(20);
	expect(told()).toBe(before);

	// She is not heard there any more, and nothing comes straight: without that word nobody would hear her at all.
	hears.mockReturnValue(false);
	const not = () => socket.all('call-offer').filter(({ offer }) => offer.hearsYou === false).length;
	await pass(20);
	expect(not()).toBeWithin(3, 5);
	line(ann, GOOD);
	const then = (await pass(2), not());
	await pass(20);
	expect(not()).toBe(then);
	hears.mockRestore();
});

test('in a group somebody who was muted from the beginning is not told again and again that nobody hears them', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	await annSays(socket, { hearsYou: true });
	line(ann, GOOD, false);
	const words = socket.all('call-offer').length;
	await pass(60);
	expect(socket.all('call-offer').length).toBe(words);
});

test('in a group the own voice goes straight again when the server has said nothing for seconds', async () => {
	const socket = connect(), { emit } = socket;
	let answers = true;
	socket.emit = (event, data) => { if (event === 'wabidb-ping' && data.mark && answers) queueMicrotask(() => socket.receive('wabidb-pong', data)); return emit.call(socket, event, data); };
	const ann = await inGroupWithAnn(socket);
	await annSays(socket, { hearsYou: true });
	line(ann, GOOD, false);
	await talk(20);
	expect(voiceTo(ann)).toBeNull();
	answers = false;
	hers = null;
	await talk(3);
	expect(voiceTo(ann)).toBeNull(); // a weak line does that now and then
	await talk(4);
	expect(voiceTo(ann)).toMatchObject({ enabled: true });
	calling.toggleMute();
	await talk(2);
	expect(voiceTo(ann)).toMatchObject({ enabled: false }); // silence, and by that the others know
	calling.toggleMute();
	answers = true;
	await talk(3);
	expect(voiceTo(ann)).toBeNull();
});

test('in a group somebody who has lost the way through the server hears this person straight, until that way is back', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	await annSays(socket, { hearsYou: true });
	line(ann, GOOD, false);
	await talk(10);
	expect(voiceTo(ann)).toBeNull();
	hers = null; // she says nothing at all
	await talk(10);
	expect(voiceTo(ann)).toBeNull();
	line(ann, GOOD); // what she says comes straight again, and nothing of it through the server
	await talk(3);
	expect(voiceTo(ann)).toMatchObject({ enabled: true });
	hers = 'full'; // both ways: the word that she is heard there got lost
	await talk(3);
	expect(voiceTo(ann)).toBeNull();
});

test('in a group an older app gets the voice once from somebody on a weak line, as long as it is there through the server as well', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket, null);
	voiceRoom.begin(performance.now(), 2_000);
	await talk(2);
	expect(voiceTo(ann)).toMatchObject({ enabled: true });
	hers = 'full';
	await talk(2);
	expect(voiceTo(ann)).toBeNull();
	hers = null;
	calling.handleGroupCallParticipantLeft({ channelId: 'group', userId: 'user-2' });
	const again = await joins(socket, 'user-2', 'Ann'); // this time nothing of hers comes through the server
	await talk(2);
	expect([again === ann, voiceTo(again)]).toMatchObject([false, { enabled: true }]);
});

test('in a group the straight pictures give way when the line to the server is weak, and not because of a voice that rests', async () => {
	const hears = spyOn(WabidbMediaRelay.prototype, 'hears').mockReturnValue(true);
	const socket = connect(), ann = await inGroupWithAnn(socket);
	const asked = () => socket.all('call-offer').filter(({ offer }) => offer.tooMuch).length;
	await annSays(socket, { hearsYou: true });
	// The browser goes on saying what it said last, before the voice rested.
	line(ann, { ...GOOD, madeUp: 0.8, lost: 0.5, room: 120_000, target: 10_000 });
	await talk(40);
	expect([goesOut(ann), asked()]).toEqual([true, 0]);
	voiceRoom.begin(performance.now(), 2_000); // the server was slow to let this person in: that alone says little
	await pass(2);
	expect([voiceRoom.thin, goesOut(ann), asked()]).toEqual([true, true, 0]);
	voiceRoom.look(performance.now(), 1_000, 0, false); // words are a second late
	await pass(2);
	expect([goesOut(ann), asked()]).toEqual([false, 1]);
	Object.assign(voiceRoom, new VoiceRoom()); // the line is good again
	await talk(15);
	expect(goesOut(ann)).toBe(true);
	hears.mockRestore();
});

test('in a group no picture is tried on the line of somebody who needs thin voices, and it is back soon after', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	await annSays(socket, { hearsYou: true, tooMuch: true });
	const back = async (within: number) => {
		for (let second = 0; second < within && !goesOut(ann); second++) await pass(1);
		return goesOut(ann);
	};
	hers = 'thin';
	await pass(2);
	expect(await back(300)).toBe(false);
	hers = 'full';
	expect(await back(15)).toBe(true);
});

test('in a group somebody who is heard only straight is asked for less when that comes in pieces', async () => {
	const hears = spyOn(WabidbMediaRelay.prototype, 'hears').mockReturnValue(false);
	const socket = connect(), ann = await inGroupWithAnn(socket);
	line(ann, { ...GOOD, madeUp: 0.8 });
	await pass(5);
	expect([goesOut(ann), socket.all('call-offer').some(({ offer }) => offer.tooMuch)]).toEqual([false, true]);
	hears.mockRestore();
});

test('in a group nobody waits for the look at somebody else', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket), cat = await joins(socket, 'user-3', 'Cat');
	pictureOf(ann).setParameters = () => new Promise<void>(() => {}); // the browser never answers for hers
	await pass(5);
	for (const one of [ann, cat]) line(one, WEAK);
	await pass(10);
	expect(goesOut(cat)).toBe(false);
});

test('in a group a voice that stops on the straight way is no mute', async () => {
	const socket = connect(), ann = await inGroupWithAnn(socket);
	const voice = Object.assign(new FixtureTrack('audio'), { muted: false, onmute: () => {} }) as unknown as MediaStreamTrack;
	(ann as unknown as RTCPeerConnection).ontrack!({ track: voice, streams: [new MediaStream([voice])] } as unknown as RTCTrackEvent);
	await annSays(socket, { hearsYou: true });
	Object.assign(voice, { muted: true });
	voice.onmute!({} as Event);
	expect(get(calling.activeCalls)[0].isAudioEnabled).toBe(true);
});
