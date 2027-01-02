// REAL BUG. "Go in" under "My communities" made the app forget that a saved place in another house is
// reached through the app itself: it was never connected to again, and the place stayed silent for good.
import { expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
mock.module('../savedServerActions', () => ({ recordSuccessfulServerConnection: () => {}, renameLocalSavedServer: () => {} }));
function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return { get length() { return values.size; }, clear() { values.clear(); },
		getItem(key) { return values.get(key) ?? null; }, key(i) { return [...values.keys()][i] ?? null; },
		removeItem(key) { values.delete(key); }, setItem(key, value) { values.set(key, value); } };
}
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
const empty = () => class { get url() { return ''; } get currentSrc() { return ''; } get value() { return ''; } };
class Part { setAttribute() {} getAttribute() { return null; } setAttributeNS() {} getAttributeNS() { return null; } get innerHTML() { return ''; } set innerHTML(_: string) {} get outerHTML() { return ''; } }
Object.defineProperty(globalThis, 'window', { configurable: true, value: {
	location: { origin: 'tauri://localhost', hostname: 'localhost', protocol: 'tauri:', port: '', assign() {}, replace() {} },
	fetch: async () => new Response('ok'), XMLHttpRequest: class { open() {} send() {} get responseURL() { return ''; } }, WebSocket: class { send() {} get url() { return ''; } },
	Element: Part, Request, Response: empty(), Attr: empty(), CSSStyleDeclaration: class { getPropertyValue() { return ''; } setProperty() {} },
	HTMLImageElement: empty(), HTMLSourceElement: empty(), HTMLMediaElement: empty(), HTMLVideoElement: empty(), HTMLTrackElement: empty(), HTMLInputElement: empty(), HTMLLinkElement: empty(),
	document: { implementation: { createHTMLDocument: () => ({}) } }, navigator: {}, addEventListener() {}
} });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });

const { getConfiguredServerUrl } = await import('../serverUrl');
const { openCommunity } = await import('../desktopHosting');
const { doorOf, installTunnelDoor, tunnelDoor, useDoor } = await import('../tunnelDoor');
const tunnel = (proxyPort: number) => ({ connected: true, proxyPort, tunnelKey: 'ab'.repeat(32) });
const [first, second] = ['http://127.0.0.1:21001', 'http://127.0.0.1:21002'];

test('from one place in another house to the other and back, as often as somebody likes', async () => {
	useDoor(doorOf(tunnel(21001)));
	useDoor(doorOf(tunnel(21002)));
	const connected: number[] = [];
	for (const place of [first, second, first]) {
		await openCommunity(place);
		// The page opens anew.
		await installTunnelDoor(async () => tunnel(0), true, { url: getConfiguredServerUrl(), open: async (port) => { connected.push(port); return tunnel(port); } });
		expect(tunnelDoor()?.origin).toBe(place);
	}
	expect(connected).toEqual([21001, 21002, 21001]);
});
