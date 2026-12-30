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

const LAPTOP = { deviceId: 'default', label: 'Laptop' }, HEADSET = { deviceId: 'headset', label: 'Headset' };
const plugged = (...these: typeof microphones) => { microphones.splice(0, microphones.length, ...these); };
/** Microphones that are switched on now. */
const on = () => tracks.filter((track) => track.kind === 'audio' && track.readyState === 'live');
const words = (key: keyof typeof en.call, name = '') => en.call[key].replace('{name}', name);
/** What the app has said since the test began. */
let before = 0;
const said = () => { const { current, queued } = get(toasts); return [current, ...queued].filter((one) => one && one.id > before).map((one) => one!.message); };
const heard = (socket: FixtureSocket) => { const sent = socket.all('wabidb-media').length; speak(); return socket.all('wabidb-media').length > sent; };

let socket: FixtureSocket;
const join = async () => { await calling.joinVoiceChannel(socket as never, 'room'); await settle(); };
const leave = async () => { calling.cleanupAllConnections(); await disconnectWabidbCall(); await settle(); };
beforeEach(async () => {
	plugged(LAPTOP, HEADSET);
	const { current, queued } = get(toasts);
	before = Math.max(0, ...[current, ...queued].map((one) => one?.id ?? 0));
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

test('one that does not start: another one stays in use, and people read which', async () => {
	plugged(LAPTOP, { ...HEADSET, busy: true });
	await pickCallDevice('audioinput', 'headset');
	await settle();
	expect(on().map(({ label }) => label)).toEqual(['Laptop']);
	expect([heard(socket), get(callDevices).microphone, said()]).toEqual([true, 'default', [words('mic_not_started', 'Laptop')]]);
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

test('after the call nothing is switched on and nothing is said', async () => {
	const [laptop] = on();
	calling.cleanupAllConnections();
	await settle();
	laptop.unplug();
	devicesChanged();
	await settle();
	expect([on(), said()]).toEqual([[], []]);
});
