import { afterAll, expect, mock, test } from 'bun:test';
import { createServer } from 'node:http';

// After a restart everybody comes back at once, and the server answers some of them
// "429 Too Many Requests" when they open the live connection. The app tries again by itself.

let refused = 0;
let opened = 0;
let waiting: ((body: string) => void) | null = null;
let ready = '';
const server = createServer((request, response) => {
	response.setHeader('access-control-allow-origin', '*');
	const url = new URL(request.url ?? '/', 'http://localhost');
	if (!url.pathname.startsWith('/socket.io')) { response.statusCode = 404; response.end('{}'); return; }
	if (!url.searchParams.has('sid')) {
		if (refused < 2) { refused += 1; response.statusCode = 429; response.end('{"error":"Rate limit exceeded"}'); return; }
		opened += 1;
		response.end('0{"sid":"AAAAAAAAAAAAAAHs","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":100000}');
		return;
	}
	if (request.method === 'POST') {
		request.resume().on('end', () => { 
			response.end('ok');
			if (waiting) waiting('40{"sid":"one"}'); else ready = '40{"sid":"one"}';
			waiting = null;
		});
		return;
	}
	if (ready) { response.end(ready); ready = ''; } else waiting = (body) => response.end(body);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
// As much of a browser as the connection needs.
const kept = new Map<string, string>();
const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, String(value)), removeItem: (key: string) => void kept.delete(key), clear: () => kept.clear(), key: () => null, length: 0 };
const page = { location: new URL(address), localStorage: storage, sessionStorage: storage, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener() {} }), setTimeout, clearTimeout, setInterval, clearInterval };
Object.assign(globalThis, { window: page, localStorage: storage, sessionStorage: storage, location: page.location });
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const serverUrl = await import('./serverUrl');
mock.module('./serverUrl', () => ({ ...serverUrl, getServerUrl: () => address }));
mock.module('./addonInventory', () => ({ hasAddonCapability: async () => false, capabilityToPluginRecord: () => null, fetchPluginInventory: async () => [], resetAddonCapabilityCache: () => {} }));
const { socketManager } = await import('./socketConnection');
afterAll(() => server.close());

test('a refused opening is tried again until it is let in', async () => {
	const manager = socketManager;
	const socket = manager.connect('hana', 'a-token');
	expect(socket).toBeTruthy();
	const until = Date.now() + 12_000;
	let live = false;
	while (!live && Date.now() < until) {
		live = Boolean((manager as unknown as { socketInstance: { connected: boolean } | null }).socketInstance?.connected);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	expect({ refused, opened, live }).toEqual({ refused: 2, opened: 1, live: true });
}, 15_000);

test('a server that says nothing for too long is looked for again, without a reload', async () => {
	const manager = socketManager as unknown as { heartbeat: { onHeartbeatTimeout: () => void }; socketInstance: { connected: boolean } | null; getState: () => string };
	const before = manager.socketInstance;
	manager.heartbeat.onHeartbeatTimeout();
	expect(manager.getState()).toBe('reconnecting');
	const until = Date.now() + 12_000;
	while (!(manager.socketInstance !== before && manager.socketInstance?.connected) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
	expect({ opened, state: manager.getState() }).toEqual({ opened: 2, state: 'connected' });
}, 15_000);
