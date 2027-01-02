import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

let look = () => {}; // the sampler's own clock
(globalThis as any).window = Object.assign(globalThis.window ?? {}, { setInterval: (run: () => void) => { look = run; return 1; }, clearInterval: () => {} });

/** The connection to the server; `way` is how long an answer takes. */
function line(way: number) {
	let hear: ((data: unknown) => void) | undefined;
	return { connected: true, way, asked: 0, on: (name: string, listener: typeof hear) => { if (name === 'wabidb-pong') hear = listener; },
		emit(name: string, data: unknown) { if (name === 'wabidb-ping') { this.asked++; now += this.way; hear?.(data); } } };
}
let now = 1_000_000, socket = line(40);
const realNow = Date.now;
beforeEach(() => { Date.now = () => now; });
/** The calls that go through the server now, and how much each has sent and got. */
let relays = [{ sentBytes: 0, recvBytes: 0 }];
mock.module('./callingWabidb', () => ({ getWabidbRelayDiagnostics: () => relays }));
mock.module('./socketConnection', () => ({ getSocket: () => socket }));
const { startCallDiagnosticsPolling, stopCallDiagnosticsPolling } = await import('./callingDiagnostics');
const { callConnectionDiagnostics } = await import('./callingStateStores');
const { callSessionManager } = await import('./callSessionManager');
afterEach(() => { stopCallDiagnosticsPolling(); Date.now = realNow; });

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function ping(): Promise<number | null> { look(); await settled(); look(); await settled(); return get(callConnectionDiagnostics).pingMs; }

test('the ping of a call over the server is the one of the connection there is now', async () => {
	startCallDiagnosticsPolling(() => []);
	await settled();
	expect(await ping()).toBe(40);
	socket = line(200); // the app makes a new one each time the line was gone
	expect(await ping()).toBe(200);
});

test('a group shows the line to the server, asks there every other second, and looks at its straight lines every second', async () => {
	socket = line(60);
	callSessionManager.register({ id: 'group', kind: 'group' });
	callSessionManager.markConnected('group', 'wabidb');
	let looks = 0;
	const pc = { connectionState: 'connected', getStats: async () => new Map(), getSenders: () => [], getTransceivers: () => [] };
	startCallDiagnosticsPolling(() => [{ pc, type: 'call', channelId: 'group', viewSessionId: 'group' }] as never,
		{ throughServer: () => { looks++; return null; }, screenOf: () => undefined, getsPictures: () => false, inTurn: (_state, work) => work(), say: () => {} });
	await settled();
	for (let second = 0; second < 5; second++) { now += 1000; look(); await settled(); }
	expect(get(callConnectionDiagnostics)).toMatchObject({ source: 'wabidb', pingMs: 60 });
	expect([looks, socket.asked]).toEqual([6, 3]);

	// A voice room beside it ends, and then the way through the server is gone altogether.
	const numbers = async () => { now += 1000; look(); await settled(); return get(callConnectionDiagnostics); };
	relays = [{ sentBytes: 5_000, recvBytes: 5_000 }, { sentBytes: 90_000, recvBytes: 90_000 }];
	await numbers();
	relays = [{ sentBytes: 6_000, recvBytes: 7_000 }];
	expect(await numbers()).toMatchObject({ source: 'wabidb', outboundKbps: null, inboundKbps: null });
	relays = [{ sentBytes: 7_000, recvBytes: 9_000 }];
	expect(await numbers()).toMatchObject({ source: 'wabidb', outboundKbps: expect.any(Number), inboundKbps: expect.any(Number) });
	relays = [];
	await numbers();
	expect(await numbers()).toMatchObject({ source: 'webrtc' });
	relays = [{ sentBytes: 0, recvBytes: 0 }];
	callSessionManager.unregister('group');
});
