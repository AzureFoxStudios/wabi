import { beforeEach, describe, expect, test } from 'bun:test';
import type { TunnelStatus } from './tunnelDoor';
import { SmallElement } from '../../test/smallPage';

const kept = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
	configurable: true,
	value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => kept.delete(key) }
});

/** A window with the parts of a browser a request can leave through; each writes down what it was given. */
const went: string[] = [];
class Xhr { open(_method: string, url: string, sync?: boolean) { went.push(`xhr ${url} ${sync}`); } send(body?: unknown) { went.push(`xhr body ${body}`); } get responseURL() { return ''; } }
class Socket { constructor(readonly address: string, readonly protocols?: string) { went.push(`socket ${address}`); } send(data: unknown) { went.push(`socket data ${data}`); } get url() { return this.address; } }
class Node_ extends SmallElement {
	setAttribute(name: string, value: string) { this.attributes[name] = value; } getAttribute(name: string) { return this.attributes[name] ?? null; }
	setAttributeNS(_space: string, name: string, value: string) { this.attributes[name] = value; } getAttributeNS(_space: string, name: string) { return this.attributes[name] ?? null; }
	get innerHTML() { return this.childNodes.map((one) => ('nodeValue' in one ? one.nodeValue : String(one))).join(''); } set innerHTML(_markup: string) {} get outerHTML() { return ''; }
	toString() { return `<${this.localName}${Object.entries(this.attributes).map(([name, value]) => ` ${name}="${value}"`).join('')}>${this.innerHTML}`; } }
/** What somebody marked for a copy, and what the page listens for. */
let marked: { rangeCount: number; isCollapsed: boolean; getRangeAt: () => { cloneContents: () => (Node_ | string)[] }; toString: () => string };
const heard: Record<string, (event: object) => void> = {};
const empty = () => class { get url() { return ''; } get currentSrc() { return ''; } get value() { return ''; } };
class Style { getPropertyValue() { return ''; } setProperty(name: string, value: string) { went.push(`style ${name} ${value}`); } }
Object.defineProperty(globalThis, 'window', {
	configurable: true,
	value: {
		fetch: async (input: string | Request, init?: RequestInit) => { went.push(`fetch ${typeof input === 'string' ? input : `${input.method} ${input.url}`}${init?.body ? ` ${init.body}` : ''}`); return new Response('ok'); },
		XMLHttpRequest: Xhr, WebSocket: Socket, Element: Node_, Request, Response: empty(), Attr: empty(), CSSStyleDeclaration: Style,
		HTMLImageElement: empty(), HTMLSourceElement: empty(), HTMLMediaElement: empty(), HTMLVideoElement: empty(), HTMLTrackElement: empty(), HTMLInputElement: empty(), HTMLLinkElement: empty(),
		document: { implementation: { createHTMLDocument: () => ({ createElement: (name: string) => new Node_(name) }) } }, navigator: {},
		getSelection: () => marked, addEventListener: (type: string, hear: (event: object) => void) => { heard[type] = hear; }
	}
});
Object.assign(globalThis, { Element: Node_, HTMLInputElement: empty(), HTMLTextAreaElement: empty() });

const { closedToOthers, doorOf, forgetTunnelAddress, installTunnelDoor, isTunnelAddress, keyedAttribute, keyedUrl, tunnelDoor, useDoor, waitsToBeOpened, withoutKey } = await import('./tunnelDoor');
const view = window as unknown as { fetch: typeof fetch; XMLHttpRequest: typeof XMLHttpRequest; WebSocket: typeof WebSocket };
const KEY = 'ab'.repeat(32);
const DOOR = 'http://127.0.0.1:41000';
const KEYED = `${DOOR}/_wabi-tunnel/${KEY}`;
const door = (open = false) => ({ origin: DOOR, key: KEY, open });

beforeEach(() => { useDoor(door()); went.length = 0; });

describe('an address', () => {
	test('at the door gets the key once, and loses it again', () => {
		for (const [plain, keyed] of [
			[DOOR, `${KEYED}/`], [`${DOOR}/`, `${KEYED}/`], [`${DOOR}/api/x?a=1#b`, `${KEYED}/api/x?a=1#b`], [`${DOOR}?room=1`, `${KEYED}/?room=1`],
			['ws://127.0.0.1:41000/socket.io/?EIO=4', `ws://127.0.0.1:41000/_wabi-tunnel/${KEY}/socket.io/?EIO=4`]
		]) {
			expect(keyedUrl(plain)).toBe(keyed);
			expect(keyedUrl(keyed)).toBe(keyed);
			expect(keyed.replace(`/_wabi-tunnel/${KEY}`, '')).toBe(withoutKey(keyed));
		}
	});
	test('anywhere else never gets it', () => {
		for (const other of [
			'http://127.0.0.1:41001/api', 'http://127.0.0.1:410000/api', 'http://127.0.0.1:41000.evil.invalid/x', 'http://127.0.0.1:41000@evil.invalid/x',
			'https://chat.invalid/', `https://evil.invalid/?next=${DOOR}/api`, 'tauri://localhost/x', '/uploads/a.png', 'data:text/plain,x', ''
		]) expect([other, keyedUrl(other)]).toEqual([other, other]);
	});
	test('of a tunnel that is gone loads nothing, and any other is as it was', () => {
		useDoor(null);
		expect(keyedAttribute({ localName: 'img' }, 'src', `${DOOR}/uploads/a.png?ls=key`)).toBe('data:,');
		expect(keyedAttribute({ localName: 'div' }, 'style', `background:url("${DOOR}/a.png")`)).toBe('background:url("data:,")');
		expect(keyedAttribute({ localName: 'a' }, 'href', `${DOOR}/a.png`)).toBe(`${DOOR}/a.png`);
		expect(keyedUrl('http://127.0.0.1:41999/api')).toBe('http://127.0.0.1:41999/api');
	});
});

test('what loads by itself gets the key, a link that can be copied does not', () => {
	const given = (tag: string, name: string, value = `${DOOR}/a.png`) => keyedAttribute({ localName: tag }, name, value);
	for (const [tag, name] of [['img', 'src'], ['IMG', 'SRC'], ['source', 'src'], ['video', 'poster'], ['audio', 'src'], ['image', 'href'], ['use', 'xlink:href'], ['link', 'href']]) {
		expect([tag, given(tag, name)]).toEqual([tag, `${KEYED}/a.png`]);
	}
	for (const [tag, name] of [['a', 'href'], ['iframe', 'src'], ['img', 'alt'], ['div', 'data-src'], ['form', 'action']]) expect([tag, given(tag, name)]).toEqual([tag, `${DOOR}/a.png`]);
	expect(given('img', 'srcset', `${DOOR}/a.png 1x, https://x.invalid/?u=${DOOR}/b.png 2x`)).toBe(`${KEYED}/a.png 1x, https://x.invalid/?u=${DOOR}/b.png 2x`);
	expect(given('div', 'style', `color:red;background:url("${DOOR}/a.png"), url(${DOOR}/b.png), url(https://x.invalid/?u=${DOOR}/c)`))
		.toBe(`color:red;background:url("${KEYED}/a.png"), url(${KEYED}/b.png), url(https://x.invalid/?u=${DOOR}/c)`);
});

test('every way out of the page adds the key at the door and takes it off elsewhere', async () => {
	await view.fetch(`${DOOR}/api/x`);
	await view.fetch(new URL(`${DOOR}/api/url`));
	await view.fetch(new Request(`${DOOR}/api/y`, { method: 'POST', body: 'b' }));
	await view.fetch(`https://other.invalid/?u=${KEYED}/x`, { method: 'POST', body: `see ${KEYED}/uploads/a.png` });
	const xhr = new view.XMLHttpRequest();
	xhr.open('POST', `${DOOR}/socket.io/`);
	xhr.send(`42["message","${KEYED}/a"]`);
	const socket = new view.WebSocket('ws://127.0.0.1:41000/socket.io/');
	socket.send(`${KEYED}/a`);
	expect(went).toEqual([
		`fetch ${KEYED}/api/x`, `fetch ${KEYED}/api/url`, `fetch ${KEYED}/api/y [object ArrayBuffer]`,
		`fetch https://other.invalid/?u=${DOOR}/x see ${DOOR}/uploads/a.png`,
		`xhr ${KEYED}/socket.io/ true`, `xhr body 42["message","${DOOR}/a"]`,
		`socket ws://127.0.0.1:41000/_wabi-tunnel/${KEY}/socket.io/`, `socket data ${DOOR}/a`
	]);
	expect(socket.url).toBe('ws://127.0.0.1:41000/socket.io/');
});

/** What the clipboard holds after somebody marked this and copied it. */
function copied(...parts: (Node_ | string)[]): Record<string, string> {
	marked = { rangeCount: 1, isCollapsed: false, getRangeAt: () => ({ cloneContents: () => parts }), toString: () => 'what the browser says' };
	const kinds: Record<string, string> = {};
	heard.copy({ clipboardData: { setData: (kind: string, words: string) => { kinds[kind] = words; } }, preventDefault() {} });
	return kinds;
}
const node = (name: string, inside: (Node_ | string)[] = [], attributes: Record<string, string> = {}) => new Node_(name, attributes, inside);
const picture = () => { const one = node('img'); one.setAttribute('src', `${DOOR}/a.png`); return one; };
const cover = () => node('span', [node('b', ['the butler'])], { class: 'spoiler', 'data-spoiler': 'true' });

test('words that nobody opened stay out of a copy that is made here, as they do when the browser makes it', () => {
	expect(copied(picture(), node('p', ['the lake']), 'it was ', cover(), ' in the end')).toEqual({ 'text/html': `<img src="${DOOR}/a.png"><p>the lakeit was  in the end`, 'text/plain': 'the lake\n\nit was in the end' });
	expect(copied(picture(), 'the lake')['text/plain']).toBe('what the browser says');
});

test('a copy that is made here keeps its lines, the blanks of code and the cells of a table', () => {
	const code = 'for one in all:\n\n    if one:\n        row(one)';
	const row = (...cells: string[]) => node('tr', cells.map((words) => node('td', [words])));
	const words = copied(
		node('div', [node('div', ['K'], { class: 'avatar-placeholder' }), node('p', ['look', node('br'), 'here ', cover()]), '\n', node('pre', [node('code', [code])])]),
		node('div', [picture(), node('span', ['Download '], { class: 'sr-only' }), node('table', [node('tbody', [row('who', 'key'), row('Iris', ''), row('', 'stone')])]), '\n', node('ul', [node('li', ['one']), '\n', node('li', ['two'])])])
	)['text/plain'];
	expect(words).toBe(`look\nhere\n\n${code}\nwho\tkey\nIris\t\n\tstone\none\ntwo`);
	// Nothing is left of a paragraph without words, and no empty line stands at either end.
	expect(copied(node('p', [cover()]), picture(), node('p', ['one']), node('p', [cover()]), node('p', ['two']), node('p', [picture()]))['text/plain']).toBe('one\n\ntwo');
	// A translation has its line ends in its words.
	expect(copied(picture(), cover(), node('span', ['one\n\ntwo\nthree']))['text/plain']).toBe('one\n\ntwo\nthree');
});

test('a copy that is made here takes along only what the page says, and a clock once', () => {
	const silent = [node('style', ['.row { margin: 0; }']), node('script', ['run()']), ...['audio', 'video'].map((name) => node(name, ['This cannot be played here'])), node('div', [node('button', ['(y)'])], { class: 'message-actions w-tool' })];
	const line = (name: string, more: string) => node('div', [name, node('time', [more ? '1 January, 12:12' : '12:12'], { class: `timestamp${more}` })]);
	const words = copied(picture(), cover(), node('time', ['12:12'], { class: 'msg-time' }), line('Iris ', ''), node('div', [node('p', ['the lake']), ...silent]), line('Rose ', ' timestamp--full'))['text/plain'];
	expect(words).toBe('12:12\nIris\nthe lake\n\nRose 1 January, 12:12');
});

test('code keeps the blanks at its end, and a copy with its looks says nothing that the page does not', () => {
	expect(copied(picture(), cover(), node('pre', [node('code', ['one  \ntwo  \n\n'])]), node('p', ['three']))['text/plain']).toBe('one  \ntwo  \n\nthree');
	const row = [node('div', ['K'], { class: 'avatar-placeholder' }), 'Iris ', node('time', ['12:12'], { class: 'timestamp' }), node('button', ['(y)'], { class: 'message-actions' }), node('span', ['Download'], { class: 'sr-only' }), node('style', ['.row {}'])];
	expect(copied(picture(), node('div', row), node('time', ['12:12'], { class: 'msg-time' }))['text/html']).toBe(`<img src="${DOOR}/a.png"><div>Iris <time class="msg-time">12:12`);
});

test('nothing is sent to an old address of a tunnel, until somebody chooses it for a server', async () => {
	useDoor({ ...door(), origin: 'http://127.0.0.1:42000' });
	for (const send of [() => view.fetch(`${DOOR}/api/x`), async () => new view.XMLHttpRequest().open('GET', `${DOOR}/x`), async () => new view.WebSocket('ws://127.0.0.1:41000/')]) {
		expect(await send().then(() => 'sent', (error) => String(error))).toBe('TypeError: Private access is not connected');
	}
	expect(went).toEqual([]);
	forgetTunnelAddress('http://127.0.0.1:42000');
	forgetTunnelAddress(DOOR);
	await view.fetch(`${DOOR}/api/x`);
	expect(went).toEqual([`fetch ${DOOR}/api/x`]);
});

test('of two places in other houses, the one that is not connected waits', () => {
	useDoor({ ...door(), origin: 'http://127.0.0.1:42000' });
	expect(waitsToBeOpened(DOOR)).toBe(true);
	expect(waitsToBeOpened('http://127.0.0.1:42000')).toBe(false);
	expect(waitsToBeOpened('https://wabi.example')).toBe(false);
	useDoor(door());
	expect(waitsToBeOpened(`${DOOR}/`)).toBe(false);
	// Open or not, it is one of the tunnels'.
	expect([`${DOOR}/`, 'http://127.0.0.1:3001', 'https://wabi.example'].map(isTunnelAddress)).toEqual([true, false, false]);
	expect(waitsToBeOpened('http://127.0.0.1:42000')).toBe(true);
	forgetTunnelAddress('http://127.0.0.1:42000');
});

test('however often somebody came in by an invitation, a saved place is still opened', async () => {
	const visit = (port: number) => useDoor(doorOf({ connected: true, proxyPort: port, tunnelKey: KEY, visiting: true }));
	for (let port = 43000; port < 43100; port++) visit(port);
	const asked: number[] = [];
	const nothing = async () => ({ connected: false, proxyPort: null });
	// Still this window: nothing goes to a way in that is shut.
	useDoor(null);
	await expect(view.fetch('http://127.0.0.1:43000/x')).rejects.toThrow('Private access is not connected');
	await installTunnelDoor(nothing, true, { url: DOOR, open: async (port) => { asked.push(port); return null; } });
	expect(asked).toEqual([41000]);
	// The same address as a place of its own is kept like any other.
	visit(43100);
	expect(isTunnelAddress('http://127.0.0.1:43100')).toBe(false);
	useDoor(doorOf({ connected: true, proxyPort: 43100, tunnelKey: KEY }));
	expect(isTunnelAddress('http://127.0.0.1:43100')).toBe(true);
	useDoor(null);
	forgetTunnelAddress('http://127.0.0.1:43100');
});

test('the browser is another program', () => {
	expect(closedToOthers(`${DOOR}/x`)).toBe(true);
	expect(closedToOthers('http://127.0.0.1:41001/x')).toBe(false);
	useDoor(door(true));
	expect(closedToOthers(`${DOOR}/x`)).toBe(false);
	expect(tunnelDoor()).toEqual({ origin: DOOR, open: true });
});

test('only a whole answer of the app is a door', () => {
	expect(doorOf({ connected: true, proxyPort: 41000, tunnelKey: KEY })).toEqual(door());
	for (const status of [null, { connected: false, proxyPort: 41000, tunnelKey: KEY }, { connected: true, proxyPort: null, tunnelKey: KEY }, { connected: true, proxyPort: 41000 }, { connected: true, proxyPort: 41000, tunnelKey: '../x' }]) {
		expect(doorOf(status)).toBeNull();
	}
});

test('the app opens even when its native part says nothing', async () => {
	await installTunnelDoor(() => Promise.reject(new Error('no')), true);
	expect(tunnelDoor()).toBeNull();
	await installTunnelDoor(async () => ({ connected: true, proxyPort: 41000, tunnelKey: KEY }), true);
	expect(keyedUrl(`${DOOR}/x`)).toBe(`${KEYED}/x`);
	expect([...kept.values()].join()).not.toContain(KEY);
});

test('a place that is reached this way only is connected to before anything else', async () => {
	const status = async () => ({ connected: false, proxyPort: null });
	const asked: number[] = [];
	const open = async (port: number) => { asked.push(port); return { connected: true, proxyPort: port, tunnelKey: KEY }; };
	await installTunnelDoor(status, true, { url: DOOR, open });
	expect(keyedUrl(`${DOOR}/x`)).toBe(`${KEYED}/x`);
	// A server on this computer that was never a tunnel, and one somewhere else.
	for (const url of ['http://127.0.0.1:3001', 'https://wabi.example', null]) await installTunnelDoor(status, true, { url, open });
	expect(asked).toEqual([41000]);
	await installTunnelDoor(status, true, { url: DOOR, open: () => Promise.reject(new Error('the port is taken')) });
	expect(tunnelDoor()).toBeNull();
});

test('a place that opens later than the page waits is there as soon as it does', async () => {
	useDoor(null);
	let done = (_: TunnelStatus | null) => {};
	const open = () => new Promise<TunnelStatus | null>((resolve) => { done = resolve; });
	const nothing = async () => ({ connected: false, proxyPort: null });
	await installTunnelDoor(nothing, true, { url: DOOR, open }, 5);
	expect(tunnelDoor()).toBeNull();
	done({ connected: true, proxyPort: 41000, tunnelKey: KEY });
	await new Promise((after) => setTimeout(after, 5));
	expect(keyedUrl(`${DOOR}/x`)).toBe(`${KEYED}/x`);
	// Whoever chose another way meanwhile keeps that one.
	useDoor(null);
	await installTunnelDoor(nothing, true, { url: DOOR, open }, 5);
	useDoor({ ...door(), origin: 'http://127.0.0.1:42000' });
	done({ connected: true, proxyPort: 41000, tunnelKey: KEY });
	await new Promise((after) => setTimeout(after, 5));
	expect(tunnelDoor()?.origin).toBe('http://127.0.0.1:42000');
});

test('an invitation\'s way in ends with the page somebody was joining on', async () => {
	let ended = 0;
	const end = async () => { ended++; };
	// Open already, or still opening.
	for (const connected of [true, false]) {
		useDoor(null);
		await installTunnelDoor(async () => ({ connected, proxyPort: 41000, tunnelKey: KEY, visiting: true }), true, { url: 'http://127.0.0.1:3001', open: async () => null, end });
		expect(tunnelDoor()).toBeNull();
	}
	expect(ended).toBe(2);
	await installTunnelDoor(async () => ({ connected: true, proxyPort: 41000, tunnelKey: KEY, visiting: false }), true, { url: null, open: async () => null, end });
	expect([ended, tunnelDoor()?.origin]).toEqual([2, DOOR]);
});

test('a pop-out gets the key from the main window, and hears when it changes', async () => {
	useDoor(null);
	const main = new BroadcastChannel('wabi-tunnel-door');
	main.onmessage = ({ data }) => { if (data?.ask) main.postMessage({ door: door() }); };
	await installTunnelDoor(() => Promise.reject(new Error('a pop-out may not ask the app')), false);
	expect(keyedUrl(`${DOOR}/x`)).toBe(`${KEYED}/x`);
	main.postMessage({ door: null });
	await new Promise((done) => setTimeout(done, 50));
	expect(tunnelDoor()).toBeNull();
	main.close();
});
