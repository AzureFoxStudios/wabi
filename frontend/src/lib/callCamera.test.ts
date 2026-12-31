/** Another camera in the middle of a call: the other side of a phone, or one from the list. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, FixtureTrack, cameras, connect, lose, settle, tracks, type FixtureSocket } from '../../test/callCoreFixture';
import { picturesOverTheServer } from '../../test/picturesOverTheServer';
import en from './i18n/locales/en.json';

const calling = await import('./calling_impl_core');
const { cameraFacing } = await import('./callingStateStores');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { callDevices, lookForCallDevices, pickCallDevice } = await import('./callDevices');
const { getPreferredCameraDeviceId, setPreferredCameraDeviceId } = await import('./mediaRuntime');
const { toasts } = await import('./toast');
const { groupMembership } = await import('./groupAccess');

const FRONT = { deviceId: 'front', label: 'Front', facing: 'user' as const }, BACK = { deviceId: 'back', label: 'Back', facing: 'environment' as const };
const usual = [...cameras];
const there = (...these: typeof cameras) => { cameras.splice(0, cameras.length, ...these); };
/** Cameras that are switched on now. */
const on = () => tracks.filter((track) => track.kind === 'video' && track.readyState === 'live').map(({ label }) => label);
const said = () => { const { current, queued } = toasts.snapshot(); return [current, ...queued].flatMap((one) => one?.message ?? []); };
/** The camera that goes to the other one over the open connection. */
const shown = () => FixturePeer.all.at(-1)!.getSenders().flatMap(({ track }) => (track?.kind === 'video' ? track.label : []));
const offers = () => socket.all('call-offer').length;

let socket: FixtureSocket;
/** A call from this device straight to the other one. */
async function call(video = false): Promise<void> {
	await calling.startCall(socket as never, 'user-2', video, { scope: 'dm', displayName: 'Ann' });
	calling.beginEstablishedDirectCall();
	await calling.createCallOffer(socket as never, 'user-2', 'Ann', { plan: { primary: 'p2p', fallback: null } });
	await settle();
}
async function groupCall(video = false): Promise<void> {
	groupMembership.beginConnection();
	const realm = groupMembership.realm()!;
	groupMembership.apply({ id: 'group', name: 'Group', type: 'group', createdAt: 0, ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' } as never, realm);
	groupMembership.finishInit(realm);
	const starting = calling.startGroupCall(socket as never, 'group', 'Group', video);
	await settle();
	socket.receive('group-call-started', { ...socket.all('call-initiate').at(-1), established: true });
	await starting;
	await settle();
}
/** The camera `one` from now on takes its time, until this is called. */
function slowly(one: typeof FRONT | typeof BACK): () => void {
	let opens!: () => void;
	const opening = new Promise<void>((resolve) => { opens = resolve; });
	there(...[FRONT, BACK].map((camera) => (camera === one ? { ...camera, opening } : camera)));
	return opens;
}
const end = async () => { calling.cleanupAllConnections(); await disconnectWabidbCall(); await settle(); };
const camera = async () => { await calling.toggleVideo(socket as never); await settle(); };
beforeEach(async () => {
	there(FRONT, BACK);
	toasts.clear();
	socket = connect();
	await call();
});
afterEach(async () => { await end(); setPreferredCameraDeviceId(null); there(...usual); FixturePeer.all.length = 0; });

test('a phone turns its camera around: the other one gets the new one over the same connection, and the first is let go', async () => {
	await camera();
	expect([on(), shown(), get(cameraFacing)]).toEqual([['Front'], ['Front'], 'user']);
	const before = offers();
	await calling.turnCamera();
	await settle();
	expect([on(), shown(), get(cameraFacing), get(calling.isVideoOff)]).toEqual([['Back'], ['Back'], 'environment', false]);
	expect(offers()).toBe(before);
	await calling.turnCamera();
	expect([on(), shown(), get(cameraFacing), said()]).toEqual([['Front'], ['Front'], 'user', []]);
});

test('it stays turned when the camera goes off and on, and the next call begins with the usual one', async () => {
	await camera();
	await calling.turnCamera();
	await camera();
	expect([on(), get(cameraFacing)]).toEqual([[], null]);
	await camera();
	expect(on()).toEqual(['Back']);
	await end();
	await call();
	await camera();
	expect(on()).toEqual(['Front']);
});

test('two presses while it turns are one', async () => {
	await camera();
	const before = tracks.length;
	await Promise.all([calling.turnCamera(), calling.turnCamera()]);
	expect([on(), said(), tracks.length - before]).toEqual([['Back'], [], 1]);
});

test('off, pressed while it turns: the key says so at once, and no camera comes any more', async () => {
	await camera();
	const opens = slowly(BACK), turn = calling.turnCamera();
	await settle();
	const off = calling.toggleVideo(socket as never);
	await settle();
	expect([get(calling.isVideoOff), shown()]).toEqual([true, []]);
	opens();
	await Promise.all([turn, off]);
	await settle();
	expect([on(), shown(), get(calling.isVideoOff), said()]).toEqual([[], [], true, []]);
});

test('off and on again while it turns: the new one comes', async () => {
	await camera();
	const opens = slowly(BACK), turn = calling.turnCamera();
	await settle();
	for (const off of [true, false]) {
		void calling.toggleVideo(socket as never);
		expect(get(calling.isVideoOff)).toBe(off);
	}
	opens();
	await turn;
	await settle();
	expect([on(), shown(), get(calling.isVideoOff), said()]).toEqual([['Back'], ['Back'], false, []]);
});

test('off, pressed at any moment while it turns: the button says what is true', async () => {
	const wrong: unknown[] = [];
	for (let moment = 0; moment < 60; moment++) {
		await camera();
		const turn = calling.turnCamera();
		for (let i = 0; i < moment; i++) await Promise.resolve();
		void calling.toggleVideo(socket as never);
		await turn;
		await settle();
		const off = get(calling.isVideoOff);
		if (on().length !== (off ? 0 : 1) || shown().length !== (off ? 0 : 1)) wrong.push({ moment, off, on: on(), shown: shown() });
		if (!off) await camera();
	}
	expect(wrong).toEqual([]);
});

test('the call ends while its camera turns, and the next one has a camera of its own: nobody reads there that one did not start', async () => {
	await camera();
	const opens = slowly(BACK), turn = calling.turnCamera();
	await settle();
	await end();
	await call(true);
	opens();
	await turn;
	await settle();
	expect([on(), said()]).toEqual([['Front'], []]);
});

test('the connection goes while it turns: no camera, and the key does not say "on"', async () => {
	await end();
	await groupCall(true);
	expect([on().length > 0, get(calling.isVideoOff)]).toEqual([true, false]);
	const opens = slowly(BACK), turn = calling.turnCamera();
	await settle();
	lose(socket);
	opens();
	await turn;
	expect([on(), get(calling.isVideoOff)]).toEqual([[], true]);
});

test('off, and then the connection goes, both before the turning has begun: the camera is off', async () => {
	await end();
	await groupCall(true);
	const turning = calling.turnCamera();
	void calling.toggleVideo(socket as never);
	lose(socket);
	await turning;
	expect([on(), get(calling.isVideoOff)]).toEqual([[], true]);
});

test('a camera that is unplugged just as it goes on: the button does not say "on"', async () => {
	const opens = slowly(FRONT), coming = calling.toggleVideo(socket as never);
	await settle();
	opens();
	while (!on().length) await Promise.resolve();
	tracks.at(-1)!.unplug();
	await coming;
	await settle();
	expect([on(), shown(), get(calling.isVideoOff)]).toEqual([[], [], true]);
});

test('a camera that never opens in one call does not hold up the next one', async () => {
	await camera();
	slowly(BACK);
	void calling.turnCamera();
	await settle();
	await end();
	await call(true);
	there(FRONT, BACK);
	await calling.turnCamera();
	expect(on()).toEqual(['Back']);
});

const begins: Record<string, () => Promise<void>> = {
	'a call I make': () => call(true),
	'a call I answer': async () => {
		calling.incomingCall.set({ userId: 'user-2', username: 'Ann', isVideoCall: true, routes: ['p2p'] });
		await calling.answerCall(socket as never, 'user-2', true);
		await settle();
	},
	'a group call': () => groupCall(true)
};
test.each(Object.keys(begins))('%s with the camera on: which way it looks is known from the beginning', async (which) => {
	const known: unknown[] = [], stop = cameraFacing.subscribe((facing) => known.push(facing)); // as the call window, which stays from call to call
	await end();
	await begins[which]();
	expect(known.at(-1)).toBe('user');
	stop();
});

test.each([true, false])('a call taken from a voice room begins with the usual camera, and so does the room afterwards (a video call: %p)', async (video) => {
	await end();
	await calling.joinVoiceChannel(socket as never, 'room');
	await camera();
	await calling.turnCamera();
	expect(new Set(on())).toEqual(new Set(['Back']));
	await call(video);
	if (!video) await camera();
	expect(on()).toEqual(['Front']);
	await calling.turnCamera();
	expect(on()).toEqual(['Back']);
	calling.endCall(socket as never);
	await settle();
	await camera();
	expect(new Set(on())).toEqual(new Set(['Front']));
});

describe('a group call, whose pictures go over the server, and to some over a connection of their own as well', () => {
	let without = () => {};
	beforeAll(() => { without = picturesOverTheServer(); });
	afterAll(() => without());
	/** What Ann gets over her own connection, and the cameras that are open: the own one and the copy for the server. */
	const both = () => [shown(), on()];
	const annComes = async () => {
		await calling.handleGroupCallParticipantJoined(socket as never, { channelId: 'group', userId: 'user-2', username: 'Ann', stableUserId: 'user-2' });
		await settle();
	};

	test('the camera that comes in place of another one goes both ways, also after it was off', async () => {
		await end();
		await groupCall(true);
		await annComes();
		expect(both()).toEqual([['Front'], ['Front', 'Front']]);
		await calling.turnCamera();
		await settle();
		expect(both()).toEqual([['Back'], ['Back', 'Back']]);
		await camera();
		expect(both()).toEqual([[], []]);
		await camera();
		expect(both()).toEqual([['Back'], ['Back', 'Back']]);
	});

	const annsCamera = () => FixturePeer.all.at(-1)!.getSenders().find(({ track }) => track?.kind === 'video')!;

	test('one connection that refuses the new camera does not switch it off for the others', async () => {
		await end();
		await groupCall(true);
		await annComes();
		annsCamera().replaceTrack = () => Promise.reject(new Error('refused'));
		await calling.turnCamera();
		await settle();
		expect([on(), get(calling.isVideoOff), said()]).toEqual([['Back', 'Back'], false, []]);
	});

	test('the button waits for nobody: the camera is out as soon as the server has it', async () => {
		await end();
		await groupCall(true);
		await annComes();
		const hers = annsCamera();
		await camera();
		hers.replaceTrack = () => new Promise(() => {});
		void calling.toggleVideo(socket as never);
		await settle();
		expect([on(), get(calling.isVideoOff)]).toEqual([['Front', 'Front'], false]);
	});

	test('Ann is shown over her own connection only while it stands: before and after that, her picture comes over the server', async () => {
		await end();
		await groupCall();
		await annComes();
		const hers = FixturePeer.all.at(-1)!, camera = new FixtureTrack('video');
		(hers as unknown as RTCPeerConnection).ontrack!({ track: camera, streams: [new MediaStream([camera as never])] } as never);
		const shown = () => get(calling.activeCalls).map(({ isVideoEnabled }) => isVideoEnabled);
		expect(shown()).toEqual([false]);
		hers.becomes('connected');
		expect(shown()).toEqual([true]);
		hers.becomes('failed');
		expect(shown()).toEqual([false]);
		camera.stop(); // it is Ann's, and must not count as one of this device
	});

	test('who came while the camera was off gets it over the server only', async () => {
		await end();
		await groupCall();
		await annComes();
		await camera();
		expect(both()).toEqual([[], ['Front', 'Front']]);
		await calling.turnCamera();
		await settle();
		expect(both()).toEqual([[], ['Back', 'Back']]);
	});
});

test('an app from before gets no new offer when the camera turns: that would build its connection anew', async () => {
	await calling.handleCallAnswer('user-2', { type: 'answer', sdp: 'a=fingerprint:sha-256 older' });
	await camera();
	await calling.handleCallAnswer('user-2', { type: 'answer', sdp: 'a=fingerprint:sha-256 older' });
	const before = offers();
	await calling.turnCamera();
	await settle();
	expect([shown(), offers()]).toEqual([['Back'], before]);
});

test('no camera on the other side: the one before goes on, and that is said', async () => {
	there(FRONT);
	await camera();
	await calling.turnCamera();
	expect([on(), shown(), get(calling.isVideoOff), said()]).toEqual([['Front'], ['Front'], false, [en.calls.no_other_camera]]);
});

test('the other side is busy: the one before goes on, also after it was off for a while', async () => {
	await camera();
	await calling.turnCamera();
	there({ ...FRONT, busy: true }, BACK);
	await calling.turnCamera();
	expect([on(), shown(), get(calling.isVideoOff), said()]).toEqual([['Back'], ['Back'], false, [en.calls.camera_not_started.replace('{name}', 'Back')]]);
	there(FRONT, BACK);
	await camera();
	await camera();
	expect(on()).toEqual(['Back']);
});

test('no camera starts any more: it is off for everybody, and the button does not say "on"', async () => {
	await camera();
	there({ ...FRONT, busy: true }, { ...BACK, busy: true });
	await calling.turnCamera();
	await settle();
	expect([on(), shown(), get(calling.isVideoOff), get(cameraFacing), said().length]).toEqual([[], [], true, null, 1]);
});

test('one from the list is in use at once, and stays the choice for the next call', async () => {
	await camera();
	await lookForCallDevices();
	expect([get(callDevices).all?.video.map(({ label }) => label), get(callDevices).camera]).toEqual([['Front', 'Back'], 'front']);
	await pickCallDevice('videoinput', 'back');
	await settle();
	expect([on(), shown(), get(callDevices).camera, getPreferredCameraDeviceId()]).toEqual([['Back'], ['Back'], 'back', 'back']);
	await end();
	await call();
	await camera();
	expect([on(), said()]).toEqual([['Back'], []]);
});

test('one from the list while the camera is off: nothing is switched on, and it is the one that comes', async () => {
	await pickCallDevice('videoinput', 'back');
	expect([on(), get(callDevices).camera]).toEqual([[], 'back']);
	await camera();
	expect([on(), said()]).toEqual([['Back'], []]);
});

test('one from the list that does not start: the one before stays in use and stays the choice, and people read which', async () => {
	await camera();
	there(FRONT, { ...BACK, busy: true });
	await pickCallDevice('videoinput', 'back');
	expect([on(), get(callDevices).camera, getPreferredCameraDeviceId(), said()])
		.toEqual([['Front'], 'front', null, [en.calls.camera_not_started.replace('{name}', 'Front')]]);
});

test('three cameras, and the one picked does not start: the one in use stays, not just any', async () => {
	const DESK = { deviceId: 'desk', label: 'Desk' };
	there(FRONT, BACK, { ...DESK, busy: true });
	await pickCallDevice('videoinput', 'back');
	await camera();
	await pickCallDevice('videoinput', 'desk');
	expect([on(), getPreferredCameraDeviceId(), said()]).toEqual([['Back'], 'back', [en.calls.camera_not_started.replace('{name}', 'Back')]]);
});
