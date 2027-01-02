import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { readDestination } from './destination';
import { homePath, pageAt, sameAddress, showPlaceInAddress } from './place';
import { load as loadOpening } from '../routes/(app)/opening/+page';

/** The rule itself is in the page: it has to know what it shows before the first file of the app is here. */
const script = /<script>\s*(\/\/ The address of this server's community[\s\S]*?)<\/script>/.exec(readFileSync(new URL('../app.html', import.meta.url), 'utf8'))![1];
const before = globalThis.window;
afterEach(() => { globalThis.window = before; });

const storage = (entries: Record<string, string> = {}) => Object.assign(Object.create({
	getItem(key: string) { return this[key] ?? null; },
	setItem(key: string, value: string) { this[key] = value; }
}), entries);

/** Opens `at` in a browser and gives back what `/` and other addresses show there. */
function open(at: string, { place = '/test' as string | null, installed = false, reload = false, local = {}, session = storage() } = {}) {
	const location = new URL(at, 'https://wabi.example.org');
	const bar: string[] = [];
	const window = { location, history: { state: null, replaceState: (_state: unknown, _title: string, to: string) => bar.push(to) } } as unknown as Window & typeof globalThis;
	expect(script).toContain('/*__WABI_PLACE__*/null');
	vm.runInNewContext(script.replace('/*__WABI_PLACE__*/null', JSON.stringify(place)), {
		window, location, navigator: {}, matchMedia: () => ({ matches: installed }),
		performance: { getEntriesByType: () => [{ type: reload ? 'reload' : 'navigate' }] },
		localStorage: storage(local), sessionStorage: session
	});
	globalThis.window = window;
	return { shows: (address = at) => pageAt(new URL(address, location)), session, bar };
}

test('without an address of its own the community stays at "/", and nothing else changes', () => {
	const { shows, bar } = open('/', { place: null });
	for (const address of ['/', '/test', '/privacy', '/?invite=abc']) expect(shows(address)).toBeUndefined();
	expect(homePath()).toBe('/');
	showPlaceInAddress();
	expect(bar).toEqual([]);
	expect(readDestination('test')).toBeNull();
});

test('with one, "/" is the opening page and the community is at its own address', () => {
	const { shows } = open('/');
	expect(shows('/')).toBe('/opening');
	for (const address of ['/test', '/test/', '/Test', '/test?view=board', '/test#channel/a/message/b']) expect(shows(address)).toBe('/');
	for (const address of ['/privacy', '/join', '/tests', '/test/more']) expect(shows(address)).toBeUndefined();
	expect(homePath()).toBe('/test');
});

test('an invitation or a link from before still leads into the community, which then shows its address', () => {
	const { shows, bar } = open('/?invite=abc#channel/a/message/b');
	expect(shows()).toBeUndefined();
	expect(shows('/?wabiShare=1')).toBeUndefined();
	expect(shows('/#channel/a/message/b')).toBeUndefined();
	showPlaceInAddress();
	expect(bar).toEqual(['/test?invite=abc#channel/a/message/b']);
	expect(sameAddress('/', '/test')).toBe(true);
	expect(sameAddress('/privacy', '/test')).toBe(false);
});

test('the installed app starts with the community', () => {
	expect(open('/', { installed: true }).shows()).toBeUndefined();
});

test('a tab that had the community open at "/" stays in it when it is loaded again', () => {
	const local = { 'wabi_persisted_auth_token:https%3A%2F%2Fwabi.example.org': 'made-up' };
	expect(open('/', { reload: true, local }).shows()).toBeUndefined();
	expect(open('/', { local }).shows()).toBe('/opening');
	// Nobody is signed in: then it was the opening page that got lost on the way.
	expect(open('/', { reload: true }).shows()).toBe('/opening');
	// It was the opening page, and it stays the opening page.
	const { session } = open('/', { local });
	expect(open('/', { reload: true, local, session }).shows()).toBe('/opening');
});

test('the opening page takes an address, an invitation or the last word of a place here', () => {
	open('/');
	const invitation = `https://friends.example.org/join#invite=${'a'.repeat(64)}`;
	for (const [typed, to] of [
		['test', '/test'], ['/Test/', '/test'], ['wabi.example.org/test', 'https://wabi.example.org/test'],
		[' friends.example.org ', 'https://friends.example.org/'], ['192.168.1.20:3001', 'http://192.168.1.20:3001/'], ['localhost:3001', 'http://localhost:3001/'],
		['https://wabi.example.org/#channel/a/message/b', 'https://wabi.example.org/test#channel/a/message/b'],
		['https://wabi.example.org/?invite=abc', 'https://wabi.example.org/test?invite=abc'],
		[invitation, invitation], ['wabi.example.org', 'here'], ['https://wabi.example.org/', 'here'],
		['', null], ['friends', null], ['my friends.example.org', null], ['javascript:alert(1)', null], ['mailto:me@example.org', null], ['https://me:word@example.org', null],
		['ftp://files.example.org', null], ['ftp://wabi.example.org/test', null]
	] as const) expect([typed, readDestination(typed)]).toEqual([typed, to]);
});

test('the opening page is only shown through the root of a server with a community address', () => {
	open('/');
	expect(() => loadOpening()).not.toThrow();
	open('/opening');
	expect(() => loadOpening()).toThrow();
	open('/', { place: null });
	expect(() => loadOpening()).toThrow();
});
