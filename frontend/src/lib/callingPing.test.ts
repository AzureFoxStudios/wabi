import { afterEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

let look = () => {}; // the sampler's own clock
(globalThis as any).window = Object.assign(globalThis.window ?? {}, { setInterval: (run: () => void) => { look = run; return 1; }, clearInterval: () => {} });

/** The connection to the server; `way` is how long an answer takes. */
function line(way: number) {
	let hear: ((data: unknown) => void) | undefined;
	return { connected: true, way, on: (name: string, listener: typeof hear) => { if (name === 'wabidb-pong') hear = listener; },
		emit(name: string, data: unknown) { if (name === 'wabidb-ping') { now += this.way; hear?.(data); } } };
}
let now = 1_000_000, socket = line(40);
const realNow = Date.now;
Date.now = () => now;
mock.module('./callingWabidb', () => ({ getWabidbRelayDiagnostics: () => [{ sentBytes: 0, recvBytes: 0 }] }));
mock.module('./socketConnection', () => ({ getSocket: () => socket }));
const { startCallDiagnosticsPolling, stopCallDiagnosticsPolling } = await import('./callingDiagnostics');
const { callConnectionDiagnostics } = await import('./callingStateStores');
afterEach(() => { stopCallDiagnosticsPolling(); Date.now = realNow; });

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function ping(): Promise<number | null> { look(); await settled(); look(); await settled(); return get(callConnectionDiagnostics).pingMs; }

test('the ping of a call over the server is the one of the connection there is now', async () => {
	startCallDiagnosticsPolling(() => [], () => {});
	await settled();
	expect(await ping()).toBe(40);
	socket = line(200); // the app makes a new one each time the line was gone
	expect(await ping()).toBe(200);
});
