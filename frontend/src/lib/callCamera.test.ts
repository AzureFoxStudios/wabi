/** Another camera in the middle of a call: the other side of a phone, or one from the list. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { FixturePeer, cameras, connect, settle, tracks, type FixtureSocket } from '../../test/callCoreFixture';
import en from './i18n/locales/en.json';

const calling = await import('./calling_impl_core');
const { cameraFacing } = await import('./callingStateStores');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { callDevices, lookForCallDevices, pickCallDevice } = await import('./callDevices');
const { getPreferredCameraDeviceId, setPreferredCameraDeviceId } = await import('./mediaRuntime');
const { toasts } = await import('./toast');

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
/** A call from this device straight to the other one, with the camera off. */
async function call(): Promise<void> {
	await calling.startCall(socket as never, 'user-2', false, { scope: 'dm', displayName: 'Ann' });
	calling.beginEstablishedDirectCall();
	await calling.createCallOffer(socket as never, 'user-2', 'Ann', { plan: { primary: 'p2p', fallback: null } });
	await settle();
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
	await Promise.all([calling.turnCamera(), calling.turnCamera()]);
	expect([on(), said()]).toEqual([['Back'], []]);
});

test('no camera on the other side: the one before goes on, and that is said', async () => {
	there(FRONT);
	await camera();
	await calling.turnCamera();
	expect([on(), shown(), get(calling.isVideoOff), said()]).toEqual([['Front'], ['Front'], false, [en.calls.no_other_camera]]);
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
		.toEqual([['Front'], 'front', null, [en.call.camera_not_started.replace('{name}', 'Front')]]);
});
