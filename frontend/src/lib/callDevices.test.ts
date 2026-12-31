/** Another microphone while the call goes on, and what people read when the one they speak into is gone. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { connect, devicesChanged, microphones, settle, speak, tracks, type FixtureSocket } from '../../test/callCoreFixture';
import en from './i18n/locales/en.json';

const calling = await import('./calling_impl_core');
const { disconnectWabidbCall } = await import('./callingWabidb');
const { callDevices, lookForCallDevices, pickCallDevice } = await import('./callDevices');
const { getPreferredMicDeviceId, setPreferredMicDeviceId } = await import('./mediaRuntime');
const { toasts } = await import('./toast');

const LAPTOP = { deviceId: 'default', label: 'Laptop' }, HEADSET = { deviceId: 'headset', label: 'Headset' }, DESK = { deviceId: 'desk', label: 'Desk' };
const plugged = (...these: typeof microphones) => { microphones.splice(0, microphones.length, ...these); };
/** Microphones that are switched on now. */
const on = () => tracks.filter((track) => track.kind === 'audio' && track.readyState === 'live');
const words = (key: keyof typeof en.call, name = '') => en.call[key].replace('{name}', name);
/** What the app has said since the test began. */
const said = () => { const { current, queued } = toasts.snapshot(); return [current, ...queued].flatMap((one) => one?.message ?? []); };
const heard = (socket: FixtureSocket) => { const sent = socket.all('wabidb-media').length; speak(); return socket.all('wabidb-media').length > sent; };

let socket: FixtureSocket;
const join = async () => { await calling.joinVoiceChannel(socket as never, 'room'); await settle(); };
const leave = async () => { calling.cleanupAllConnections(); await disconnectWabidbCall(); await settle(); };
beforeEach(async () => {
	plugged(LAPTOP, HEADSET);
	toasts.clear();
	socket = connect();
	await join();
	expect(on().map(({ label }) => label)).toEqual(['Laptop']);
});
afterEach(async () => { await leave(); setPreferredMicDeviceId(null); });

test('the one that is picked is in use at once, and stays the choice for the next call', async () => {
	await lookForCallDevices();
	expect(get(callDevices).all?.audioin.map(({ label }) => label)).toEqual(['Laptop', 'Headset']);
	await pickCallDevice('audioinput', 'headset');
	await settle();
	expect(on().map(({ label }) => label)).toEqual(['Headset']);
	expect(heard(socket)).toBe(true);
	expect([get(callDevices).microphone, getPreferredMicDeviceId()]).toEqual(['headset', 'headset']);
	await pickCallDevice('audioinput', 'default');
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Laptop'], null, []]);
});

test('one that does not start: the one before stays in use and stays the choice, and people read which', async () => {
	plugged(LAPTOP, DESK, { ...HEADSET, busy: true });
	await pickCallDevice('audioinput', 'desk');
	await pickCallDevice('audioinput', 'headset');
	await settle();
	expect(on().map(({ label }) => label)).toEqual(['Desk']);
	expect([heard(socket), get(callDevices).microphone, getPreferredMicDeviceId(), said()]).toEqual([true, 'desk', 'desk', [words('mic_not_started', 'Desk')]]);
});

test('picked twice in a row, or one after the other: the last one counts, and nobody reads that it did not start', async () => {
	plugged(LAPTOP, DESK, HEADSET);
	await Promise.all([pickCallDevice('audioinput', 'headset'), pickCallDevice('audioinput', 'headset')]);
	await settle();
	expect([on().map(({ label }) => label), said()]).toEqual([['Headset'], []]);
	await Promise.all([pickCallDevice('audioinput', 'default'), pickCallDevice('audioinput', 'desk')]);
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Desk'], 'desk', []]);
	plugged(LAPTOP, { ...DESK, busy: true }, HEADSET);
	await Promise.all([pickCallDevice('audioinput', 'desk'), pickCallDevice('audioinput', 'headset')]);
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Headset'], 'headset', []]);
});

test('several that do not start: the choice is the one from before the first of them', async () => {
	plugged(LAPTOP, { ...DESK, busy: true }, { ...HEADSET, busy: true });
	setPreferredMicDeviceId('unplugged today');
	await Promise.all([pickCallDevice('audioinput', 'desk'), pickCallDevice('audioinput', 'headset')]);
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Laptop'], 'unplugged today', [words('mic_not_started', 'Laptop')]]);
});

test('the usual one does not start: the picked one stays in use and stays the choice', async () => {
	await pickCallDevice('audioinput', 'headset');
	plugged({ ...LAPTOP, busy: true }, HEADSET);
	await pickCallDevice('audioinput', 'default');
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Headset'], 'headset', [words('mic_not_started', 'Headset')]]);
});

test('the settings are changed while the picked one is starting: it is used all the same, and nobody reads anything else', async () => {
	plugged(LAPTOP, { ...HEADSET, slow: true });
	await Promise.all([pickCallDevice('audioinput', 'headset'), calling.applyCurrentAudioProcessingToLocalTrack()]);
	await settle();
	expect([on().map(({ label }) => label), get(callDevices).microphone, getPreferredMicDeviceId(), said()]).toEqual([['Headset'], 'headset', 'headset', []]);
});

test('a browser without a device called "default": whichever it takes is right', async () => {
	plugged({ deviceId: 'laptop', label: 'Laptop' }, HEADSET);
	await pickCallDevice('audioinput', 'headset');
	await pickCallDevice('audioinput', 'default');
	await settle();
	expect([on().map(({ label }) => label), getPreferredMicDeviceId(), said()]).toEqual([['Laptop'], null, []]);
});

test('one that is not plugged in today: the call goes on with another one, and it stays the choice', async () => {
	setPreferredMicDeviceId('headset');
	await leave();
	plugged(LAPTOP);
	await join();
	expect([on().map(({ label }) => label), heard(socket), getPreferredMicDeviceId()]).toEqual([['Laptop'], true, 'headset']);
	await leave();
	plugged(LAPTOP, HEADSET);
	await join();
	expect(on().map(({ label }) => label)).toEqual(['Headset']);
});

test('unplugged: another one takes over', async () => {
	await pickCallDevice('audioinput', 'headset');
	await settle();
	const [headset] = on();
	plugged(LAPTOP);
	headset.unplug();
	await settle();
	expect(on().map(({ label }) => label)).toEqual(['Laptop']);
	expect([heard(socket), get(callDevices).microphone, said()]).toEqual([true, 'default', [words('mic_gone_other', 'Laptop')]]);
});

test('the settings try another one, and that one is unplugged: the call goes on as it was', async () => {
	const { createAudioCaptureSession } = await import('./audioCapture');
	setPreferredMicDeviceId('headset');
	await createAudioCaptureSession();
	const [inCall, tried] = on();
	expect([inCall.label, tried.label]).toEqual(['Laptop', 'Headset']);
	tried.unplug();
	await settle();
	expect([on(), said()]).toEqual([[inCall], []]);
});

test('the only one is unplugged: people read that nobody hears them, and the next one is used at once', async () => {
	plugged();
	on()[0].unplug();
	devicesChanged();
	await settle();
	expect([on(), said()]).toEqual([[], [words('mic_gone')]]);
	plugged(HEADSET);
	devicesChanged();
	await settle();
	expect(on().map(({ label }) => label)).toEqual(['Headset']);
	expect([heard(socket), said()]).toEqual([true, [words('mic_gone'), words('mic_back', 'Headset')]]);
});

test('nobody hears them, and they pick one by hand: that is the one from then on, whatever is plugged in later', async () => {
	plugged({ ...HEADSET, busy: true });
	on()[0].unplug();
	await settle();
	expect(said()).toEqual([words('mic_gone')]);
	toasts.clear();
	await pickCallDevice('audioinput', 'headset');
	await settle();
	expect([on(), said()]).toEqual([[], [words('mic_gone')]]);
	toasts.clear();
	plugged(LAPTOP, HEADSET);
	await pickCallDevice('audioinput', 'headset');
	await settle();
	const [picked] = on();
	devicesChanged();
	await settle();
	expect(on()).toEqual([picked]);
	expect([picked.label, said()]).toEqual(['Headset', []]);
});

test('a call ends while nobody hears them: the next one begins anew', async () => {
	plugged();
	on()[0].unplug();
	await settle();
	await leave();
	toasts.clear();
	plugged(HEADSET);
	await join();
	const [headset] = on();
	devicesChanged();
	await settle();
	expect([on(), said()]).toEqual([[headset], []]);
	plugged();
	headset.unplug();
	await settle();
	expect([on(), said()]).toEqual([[], [words('mic_gone')]]);
});

for (const [when, waits] of [['after the call', true], ['in the moment the call ends', false]] as const) test(`unplugged ${when}: nothing is switched on and nothing is said`, async () => {
	const [laptop] = on();
	if (!waits) laptop.unplug();
	calling.cleanupAllConnections();
	await settle();
	if (waits) laptop.unplug();
	devicesChanged();
	await settle();
	expect([on(), said()]).toEqual([[], []]);
});
