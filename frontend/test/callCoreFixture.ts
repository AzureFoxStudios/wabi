/**
 * The app's real call code in bun:test, with made-up sockets, microphones and peer connections.
 * Import this before the call modules. Nothing leaves the process.
 */
import { jest, mock } from 'bun:test';
import { readable, writable } from 'svelte/store';
import type { CallIdentity } from '../src/lib/callLock/callKeys';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false, version: '' }));
mock.module('../src/lib/callSounds', () => ({ playCallActionSound: () => {} }));

export const SERVER = 'https://one.example';
export const ME = 1;

/** The microphones that are plugged in. A browser takes the first one unless it is asked for another; it cannot open a busy one, and a slow one takes a moment. */
export const microphones: { deviceId: string; label: string; busy?: boolean; slow?: boolean }[] = [{ deviceId: 'default', label: 'Fixture microphone' }];
/** The cameras. As on a phone only one of them opens at a time. A browser takes the first one unless it is asked for another. One is there once its `opening` is over. */
export const cameras: { deviceId: string; label: string; facing?: 'user' | 'environment'; busy?: boolean; opening?: Promise<unknown> }[] = [{ deviceId: 'camera', label: 'Fixture camera' }];
const deviceChanges = new Set<() => void>();
/** The browser says that something was plugged in or out. */
export function devicesChanged(): void { for (const run of deviceChanges) run(); }

export class FixtureTrack {
	readyState: 'live' | 'ended' = 'live';
	enabled = true;
	contentHint = '';
	id = crypto.randomUUID();
	onended: (() => void) | null = null;
	private ends = new Set<() => void>();
	constructor(public kind: 'audio' | 'video', readonly from?: { deviceId: string; label: string; facing?: string }) { tracks.push(this); }
	get label() { return this.from?.label ?? ''; }
	stop() { this.readyState = 'ended'; }
	/** The device is gone: the browser ends the track, and only then says so. */
	unplug() { this.readyState = 'ended'; for (const run of this.ends) run(); }
	clone() { return Object.assign(new FixtureTrack(this.kind, this.from), { enabled: this.enabled }); }
	getSettings() { return this.from ? { deviceId: this.from.deviceId, ...(this.from.facing ? { facingMode: this.from.facing } : {}) } : {}; }
	applyConstraints() { return Promise.resolve(); }
	addEventListener(event: string, run: () => void) { if (event === 'ended') this.ends.add(run); }
	removeEventListener(_event: string, run: () => void) { this.ends.delete(run); }
}
/** Every track that was ever opened, a copy included. */
export const tracks: FixtureTrack[] = [];
export const liveTracks = (kind: 'audio' | 'video') => tracks.filter(track => track.kind === kind && track.readyState === 'live').length;

class FixtureStream {
	id = crypto.randomUUID();
	private list: FixtureTrack[];
	constructor(from: FixtureTrack[] | FixtureStream = []) { this.list = [...(from instanceof FixtureStream ? from.list : from)]; }
	getTracks() { return [...this.list]; }
	getAudioTracks() { return this.list.filter(track => track.kind === 'audio'); }
	getVideoTracks() { return this.list.filter(track => track.kind === 'video'); }
	addTrack(track: FixtureTrack) { if (!this.list.includes(track)) this.list.push(track); }
	removeTrack(track: FixtureTrack) { this.list = this.list.filter(one => one !== track); }
	addEventListener() {}
	removeEventListener() {}
}

const param = () => ({ value: 0, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} });
class FixtureNode {
	gain = param(); pan = param(); fftSize = 32; frequencyBinCount = 16; port = { postMessage() {}, onmessage: null };
	constructor(public context: unknown, public mediaStream?: FixtureStream) {}
	connect() {}
	disconnect() {}
	getByteTimeDomainData(data: Uint8Array) { data.fill(128); }
	getByteFrequencyData(data: Uint8Array) { data.fill(0); }
	/** Somebody speaks, at any time. */
	getFloatTimeDomainData(data: Float32Array) { data.fill(0.1); }
}
class FixtureAudioContext {
	state = 'running'; sampleRate = 48000; currentTime = 0; destination = new FixtureNode(this);
	audioWorklet = { addModule: () => Promise.resolve() };
	createGain() { return new FixtureNode(this); }
	createStereoPanner() { return new FixtureNode(this); }
	createAnalyser() { return new FixtureNode(this); }
	createMediaStreamSource(stream: FixtureStream) { return new FixtureNode(this, stream); }
	resume() { return Promise.resolve(); }
	close() { this.state = 'closed'; return Promise.resolve(); }
}

/** Every microphone encoder. `speak` is one page of sound from all that run. */
const recorders = new Set<{ running: boolean; ondataavailable: (page: Uint8Array) => void }>();
export function speak(): void {
	for (const recorder of recorders) if (recorder.running) recorder.ondataavailable(new Uint8Array([1, 2, 3]));
}
mock.module('opus-recorder', () => ({ default: class {
	running = false; ondataavailable = (_page: Uint8Array) => {}; onstart = () => {}; initialize = Promise.resolve();
	constructor() { recorders.add(this); }
	start() { this.running = true; this.onstart(); return Promise.resolve(); }
	pause() { this.running = false; return Promise.resolve(); }
	resume() { this.running = true; }
	stop() { this.running = false; return Promise.resolve(); }
	close() { this.running = false; recorders.delete(this); return Promise.resolve(); }
} }));

export class FixturePeer {
	static all: FixturePeer[] = [];
	connectionState = 'new'; iceConnectionState = 'new'; signalingState = 'stable';
	localDescription: unknown = null; remoteDescription: unknown = null;
	onconnectionstatechange: (() => void) | null = null;
	private lanes: any[] = [];
	constructor() { FixturePeer.all.push(this); }
	addTrack(track: FixtureTrack) { return this.addTransceiver(track).sender; }
	addTransceiver(track: FixtureTrack | 'audio' | 'video', { direction = 'sendrecv' } = {}) {
		let settings: { encodings: { active?: boolean; maxBitrate?: number }[] } = { encodings: [{}] };
		const sender = { track: typeof track === 'string' ? null : track, getParameters: () => structuredClone(settings), setParameters: (next: typeof settings) => { settings = next; return Promise.resolve(); },
			replaceTrack: (next: FixtureTrack | null) => { sender.track = next; return Promise.resolve(); }, setStreams() {} };
		const lane = { sender, receiver: { track: new FixtureTrack(typeof track === 'string' ? track : track.kind) }, direction, currentDirection: null, mid: String(this.lanes.length), setCodecPreferences() {} };
		lane.receiver.track.stop();
		this.lanes.push(lane);
		return lane;
	}
	getSenders() { return this.lanes.map(lane => lane.sender); }
	getReceivers() { return []; }
	getTransceivers() { return this.lanes; }
	getStats() { return Promise.resolve(new Map()); }
	createOffer() { return Promise.resolve({ type: 'offer', sdp: '' }); }
	createAnswer() { return Promise.resolve({ type: 'answer', sdp: '' }); }
	setLocalDescription(description: { type: string }) { this.localDescription = description; return this.takes(description, 'have-local-offer'); }
	setRemoteDescription(description: { type: string }) { this.remoteDescription = description; return this.takes(description, 'have-remote-offer'); }
	private takes({ type }: { type: string }, offered: string) {
		if (type === 'answer') for (const lane of this.lanes) lane.currentDirection = lane.direction; // that is agreed now
		this.signalingState = type === 'offer' ? offered : 'stable';
		return Promise.resolve();
	}
	addIceCandidate() { return Promise.resolve(); }
	setConfiguration() {}
	restartIce() {}
	addEventListener() {}
	removeEventListener() {}
	close() { this.connectionState = 'closed'; this.signalingState = 'closed'; }
	/** What the browser says about the way to the other side. */
	becomes(state: string) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

/** The app's second connection, for the state of calls. */
export class FixtureWebSocket {
	static OPEN = 1;
	static now: FixtureWebSocket | null = null;
	readyState = 0;
	onopen?: () => void; onmessage?: (event: { data: string }) => void; onclose?: (event: { code: number }) => void; onerror?: () => void;
	constructor() { FixtureWebSocket.now = this; queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
	/** The server, or something on the way to it, closes it. */
	drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
	send(text: string) {
		if (JSON.parse(text).type === 'authenticate') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'authenticated', user_id: ME, expires_at: Math.floor(Date.now() / 1000) + 86400 }) }));
	}
	close() { this.readyState = 3; }
}

/** One connection to the server, which answers as the real one does. */
export class FixtureSocket {
	connected = true;
	sent: [string, any][] = [];
	io: { uri: string };
	/** The relay room of this session is refused. */
	refuses = '';
	private listeners = new Map<string, Set<(data: any) => void>>();
	constructor(public id: string, uri = SERVER) { this.io = { uri }; }
	on(event: string, fn: (data: any) => void) { this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(fn)); return this; }
	off(event: string, fn: (data: any) => void) { this.listeners.get(event)?.delete(fn); return this; }
	emit(event: string, data: any) {
		if (!this.connected) return this; // the app keeps no queue for a socket that is replaced
		this.sent.push([event, data]);
		if (event === 'join-wabidb-call') queueMicrotask(() => this.receive(data.sessionId === this.refuses ? 'wabidb-call-denied' : 'wabidb-call-joined', data));
		if (event === 'voice-channel-join' || event === 'voice-channel-subscribe') queueMicrotask(() => this.receive('voice-channel-admitted', data));
		if (event === 'start-screen-share') queueMicrotask(() => this.receive('screen-share-targets', { ...data, targets: [] }));
		return this;
	}
	removeAllListeners() { this.listeners.clear(); }
	disconnect() { this.connected = false; }
	receive(event: string, data?: any) { for (const fn of [...this.listeners.get(event) ?? []]) fn(data); }
	/** Everything that was sent under this name. */
	all(event: string) { return this.sent.filter(([name]) => name === event).map(([, data]) => data); }
}

const page = globalThis as any;
const storage = () => {
	const kept = new Map<string, string>();
	return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, String(value)); }, removeItem: (key: string) => { kept.delete(key); } };
};
Object.assign(page, {
	window: page, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, location: new URL(SERVER), CSS: { escape: String }, document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], visibilityState: 'visible', cookie: '', documentElement: { setAttribute() {} } },
	addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, MediaStream: FixtureStream, AudioContext: FixtureAudioContext, WebSocket: FixtureWebSocket, RTCPeerConnection: FixturePeer,
	fetch: (input: unknown) => {
		const path = String(input);
		const room = path.match(/\/api\/channels\/([^/]+)\/join/)?.[1];
		const answer = room ? { joined: true, channelId: room } : path.includes('/api/e2ee/channels/') ? { enabled: false, devices: [], missingUserIds: [], keyEnvelopes: [] } : {};
		return Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } }));
	},
	localStorage: storage(), sessionStorage: storage()
});
Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
	getUserMedia: async (wanted: { audio?: true | { deviceId?: string | { exact: string } }; video?: boolean | { deviceId?: { exact: string }; facingMode?: { exact: string } } }) => {
		// Like Chromium: a mere wish for a device is passed over.
		const id = typeof wanted.audio === 'object' && typeof wanted.audio.deviceId === 'object' ? wanted.audio.deviceId.exact : undefined;
		const microphone = id ? microphones.find(({ deviceId }) => deviceId === id) : microphones[0];
		if (id && !microphone) throw Object.assign(new Error(''), { name: 'OverconstrainedError', constraint: 'deviceId' });
		if (wanted.audio && !microphone) throw new DOMException('Requested device not found', 'NotFoundError');
		if (wanted.audio && microphone.busy) throw new DOMException('Could not start audio source', 'NotReadableError');
		if (wanted.audio && microphone.slow) await new Promise((resolve) => setTimeout(resolve, 5));
		const { deviceId, facingMode } = typeof wanted.video === 'object' ? wanted.video : {};
		const camera = cameras.find((one) => (!deviceId || one.deviceId === deviceId.exact) && (!facingMode || one.facing === facingMode.exact));
		if (wanted.video && !camera) throw Object.assign(new Error(''), { name: cameras.length ? 'OverconstrainedError' : 'NotFoundError', constraint: '' });
		if (wanted.video && (camera!.busy || tracks.some((track) => track.kind === 'video' && track.from && track.from !== camera && track.readyState === 'live'))) {
			throw new DOMException('Could not start video source', 'NotReadableError');
		}
		if (wanted.video && camera!.opening) await camera!.opening;
		return new FixtureStream([...(wanted.audio ? [new FixtureTrack('audio', microphone)] : []), ...(wanted.video ? [new FixtureTrack('video', camera)] : [])]);
	},
	getDisplayMedia: async () => new FixtureStream([new FixtureTrack('video')]),
	getSupportedConstraints: () => ({}), enumerateDevices: async () => [...microphones.map((one) => ({ ...one, kind: 'audioinput' })), ...cameras.map((one) => ({ ...one, kind: 'videoinput' }))].map(({ deviceId, label, kind }) => ({ deviceId, label, kind, groupId: '' })),
	addEventListener: (_event: string, run: () => void) => { deviceChanges.add(run); }
} });

let socketNow: FixtureSocket | null = null;
const online = writable(true);
mock.module('../src/lib/socketConnection', () => ({ getSocket: () => socketNow, connected: online, socket: readable(null) }));
// Vite builds the list of addons; there is none here.
mock.module('../src/lib/addonInventory', () => ({ hasAddonCapability: () => false }));

const { setConfiguredServerUrl } = await import('../src/lib/serverUrl');
const { setAuthToken, setStoredDbUserId } = await import('../src/lib/authSession');
const { setAudioProcessingMode } = await import('../src/lib/mediaRuntime');
/** Who uses this page, and which server. */
export function signIn(account = ME, server = SERVER): void {
	setConfiguredServerUrl(server, false);
	setAuthToken(`header.${btoa(JSON.stringify({ sub: String(account), exp: 4102444800 }))}.fixture`);
	setStoredDbUserId(account);
}
signIn();
setAudioProcessingMode('studio');
/** What this device signs and opens with in a call of two (callLocks.ts). Most tests are about something else: without one a call is
 *  open, and says so. With one it is locked, and what goes out takes a moment. */
export const keys: { device: CallIdentity | null } = { device: null };
const e2ee = { ...await import('../src/lib/e2ee') };
mock.module('../src/lib/e2ee', () => ({ ...e2ee, callDevice: async () => keys.device }));
const { addMessages, init } = await import('svelte-i18n');
addMessages('en', (await import('../src/lib/i18n/locales/en.json')).default);
init({ fallbackLocale: 'en', initialLocale: 'en' });

// It comes with the first call, and no test waits for a file (callLocks.ts).
await import('../src/lib/callLock/parts');

const { callSocketDisconnected, callSocketInitialized } = await import('../src/lib/callSocketLifecycle');
let connections = 0;
/** The app's connection from now on. */
export function connect(uri = SERVER): FixtureSocket { socketNow = new FixtureSocket(`socket-${++connections}`, uri); online.set(true); return socketNow; }
/** The connection is gone: the app hears of it before it lets go of the socket. */
export function lose(socket: FixtureSocket): void {
	socket.connected = false;
	online.set(false);
	callSocketDisconnected(socket as never);
	socket.receive('disconnect', 'transport close');
}
/** And it lets go of that socket. Until it makes the next one it has none at all. */
export function letGo(socket: FixtureSocket): void { lose(socket); socketNow = null; }
/** A new socket is there and the server has said hello. */
export async function reconnect(uri = SERVER): Promise<FixtureSocket> {
	const socket = connect(uri);
	void callSocketInitialized(socket as never);
	await settle();
	return socket;
}
/** Time passes, for a test that has called jest.useFakeTimers(). */
export async function pass(seconds: number): Promise<void> {
	for (let second = 0; second < seconds; second++) { jest.advanceTimersByTime(1000); await settle(); }
}
/** Lets everything that is under way finish, without letting time pass. */
export async function settle(): Promise<void> { for (let turn = 0; turn < 300; turn++) await Promise.resolve(); }
