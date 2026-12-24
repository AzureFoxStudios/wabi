import { describe, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const { installOutsideLinks, placeOf } = await import('./outsideLinks');

const OWN = 'tauri://localhost';
const SIGNED = 'https://wabi.example/uploads/a.png?lk=1&le=5000&lu=2&lsi=a-b&li=3&ls=ab';

type Attributes = Record<string, string>;
class FakeLink {
	cancelled = false;
	constructor(readonly attributes: Attributes, readonly tag = 'a') {}
	matches(selector: string) { return selector.split(',').some((part) => part === `${this.tag}[href]`) && 'href' in this.attributes; }
	hasAttribute(name: string) { return name in this.attributes; }
	getAttribute(name: string) { return this.attributes[name] ?? null; }
	setAttribute(name: string, value: string) { this.attributes[name] = value; }
}

/** A window with just what the module uses; `later` runs what waits for the end of an event. */
function page(options: { frames?: string[]; origin?: string; open?: () => Promise<unknown>; isFile?: (url: URL) => boolean; server?: string } = {}) {
	const listeners = new Map<string, (event: unknown) => void>();
	const waiting: (() => void)[] = [];
	const opened: string[] = [];
	const native: unknown[][] = [];
	const files: unknown[][] = [];
	const failures: string[] = [];
	const saved: [string, Blob | Promise<Blob>][] = [];
	let blobs = 0;
	const origin = options.origin ?? OWN;
	const originalOpen = (...args: unknown[]) => { native.push(args); return 'window' as unknown as Window; };
	const view = {
		location: { origin },
		document: {
			baseURI: `${origin}/channels/1`,
			querySelectorAll: () => (options.frames ?? []).map((name) => new FakeLink({ name }, 'iframe'))
		},
		open: originalOpen as unknown as Window['open'],
		URL: { createObjectURL: (_bytes: Blob) => `blob:${origin}/${++blobs}`, revokeObjectURL(_url: string) {} },
		HTMLAnchorElement: class { click() { native.push(['click']); } },
		fetch: async (url: string) => new Response(url),
		setTimeout: (run: () => void) => waiting.push(run),
		addEventListener: (type: string, run: (event: unknown) => void, capture?: boolean) => { if (capture || /^drag|^drop/.test(type)) listeners.set(type, run); },
		removeEventListener: (type: string) => listeners.delete(type)
	};
	const stop = installOutsideLinks(view as unknown as Window & typeof globalThis, {
		open: async (url) => { opened.push(url); await options.open?.(); },
		failed: (place) => { failures.push(place); },
		save: async (name, bytes) => { saved.push([name, bytes]); },
		openFile: async (url, how) => { files.push([url, how]); },
		isFile: options.isFile ?? (() => false),
		server: () => options.server ?? ''
	});
	return {
		view, opened, files, saved, native, listeners, stop, originalOpen,
		failures,
		click(attributes: Attributes, { type = 'click', button = 0, handled = false, tag = 'a' } = {}) {
			const link = new FakeLink({ ...attributes }, tag);
			const event = { type, button, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, composedPath: () => [{}, link, {}] };
			listeners.get(type)?.(event);
			// The page's own handlers run after this one and before its answer.
			event.defaultPrevented ||= handled;
			for (const run of waiting.splice(0)) run();
			link.cancelled = event.defaultPrevented;
			return link;
		}
	};
}

describe('where an address belongs', () => {
	test('each kind of address has its place', () => {
		const place = (address: string, own = OWN) => placeOf(new URL(address, `${own}/`), own, () => false);
		expect(place('https://example.com/a')).toBe('browser');
		expect(place('http://127.0.0.1:3001/invite/x')).toBe('browser');
		for (const address of ['/privacy', '#part', 'blob:tauri://localhost/1']) expect(place(address)).toBe('leave');
		for (const address of ['file:///etc/passwd', 'steam://run/1', 'smb://host.invalid/x', 'view-source:mailto:a@example.com', 'xmpp:a@example.com', 'tauri://elsewhere/']) expect(place(address)).toBe('refuse');
		// These would run or show something of the writer's in the app's own window.
		for (const address of ['javascript:alert(1)', ' JavaScript:alert(1)', 'vbscript:x', 'data:text/html,x']) expect(place(address)).toBe('refuse');
		for (const address of ['mailto:a@example.com', 'MAILTO:a@example.com?subject=x', 'tel:123']) expect(place(address)).toBe('system');
		// Windows, where the app's own page is a web address.
		expect(place('http://tauri.localhost/privacy', 'http://tauri.localhost')).toBe('leave');
		expect(place('http://localhost:5173/privacy', 'http://localhost:5173')).toBe('leave');
	});

	test('a signed file link is a key and opens as a file, whoever the server is', () => {
		expect(placeOf(new URL(SIGNED), OWN)).toBe('file');
		expect(placeOf(new URL('https://wabi.example/uploads/a.png'), OWN)).toBe('browser');
	});
});

describe('clicks', () => {
	test('a link as messages have it opens in the browser, once', () => {
		const at = page();
		at.click({ href: 'https://example.com/a?b=1', target: '_blank', rel: 'noopener noreferrer' });
		expect(at.opened).toEqual(['https://example.com/a?b=1']);
	});

	test('a link without a target opens in the browser and cannot take the window along', () => {
		const at = page();
		const link = at.click({ href: 'https://example.com/' });
		expect(at.opened).toEqual(['https://example.com/']);
		expect(link.getAttribute('target')).toBe('_blank');
	});

	test('middle click counts, the right button does not', () => {
		const at = page();
		at.click({ href: 'https://example.com/' }, { type: 'auxclick', button: 1 });
		at.click({ href: 'https://example.com/right' }, { type: 'auxclick', button: 2 });
		expect(at.opened).toEqual(['https://example.com/']);
	});

	test('what the page already handled is not opened again', () => {
		const at = page();
		at.click({ href: 'https://example.com/' }, { handled: true });
		expect(at.opened).toEqual([]);
	});

	test('our own pages, anchors and downloads are left as they are', () => {
		const at = page();
		for (const attributes of [
			{ href: '/privacy' }, { href: '#part' },
			{ href: 'blob:tauri://localhost/1', download: 'a.txt' }, { href: 'data:image/png;base64,AA==', download: 'code.png' },
			{ href: 'https://example.com/file.zip', download: '' }, { href: 'https://[broken' }
		] as Attributes[]) {
			const link = at.click(attributes);
			expect(link.attributes).toEqual(attributes);
		}
		expect(at.opened).toEqual([]);
	});

	test('another kind of link is cancelled, or it would replace the app with an error page', () => {
		const at = page();
		for (const href of ['xmpp:a@example.com', 'sms:1', 'ftp://example.com/', 'steam://run/1']) expect(at.click({ href }).cancelled).toBe(true);
		expect(at.click({ href: '/privacy' }).cancelled).toBe(false);
		expect(at.view.open('steam://run/1')).toBeNull();
		expect([at.opened, at.native, at.failures.every((place) => place === 'refuse'), at.failures.length]).toEqual([[], [], true, 5]);
	});

	test('a link that is a script or a page in itself does nothing, whatever it asks for', () => {
		const at = page();
		for (const attributes of [
			{ href: 'javascript:alert(1)' }, { href: 'javascript:alert(1)', target: '_blank' }, { href: 'javascript:alert(1)', download: 'a.txt' },
			{ href: 'vbscript:x' }, { href: 'data:text/html,x' }
		] as Attributes[]) expect(at.click(attributes).cancelled).toBe(true);
		for (const address of ['javascript:alert(1)', 'data:text/html,x']) expect(at.view.open(address)).toBeNull();
		expect([at.opened, at.native, at.failures.length]).toEqual([[], [], 7]);
	});

	test('a page of ours in a new tab opens in the browser, at the server', () => {
		const at = page({ server: 'https://home.example' });
		at.click({ href: '/privacy?x=1#part', target: '_blank' });
		expect(at.opened).toEqual(['https://home.example/privacy?x=1#part']);
		for (const attributes of [{ href: '/privacy' }, { href: '#part', target: '_blank' }] as Attributes[]) at.click(attributes);
		page().click({ href: '/privacy', target: '_blank' });
		expect(at.opened.length).toBe(1);
	});

	test('a link that belongs to a frame in the page keeps going there', () => {
		const at = page({ frames: ['player'] });
		expect(at.click({ href: 'https://example.com/', target: 'player' }).getAttribute('target')).toBe('player');
		at.click({ href: 'https://example.com/other', target: 'elsewhere' });
		expect(at.opened).toEqual(['https://example.com/other']);
	});

	test('a file is neither handed over nor loaded over the app, and opens in Wabi', () => {
		const at = page({ isFile: () => true });
		const link = at.click({ href: SIGNED });
		expect(at.opened).toEqual([]);
		expect(at.files).toEqual([[SIGNED, {}]]);
		expect(link.getAttribute('target')).toBe('_blank');
		at.click({ href: SIGNED }, { handled: true });
		expect(at.files.length).toBe(1);
	});

	test('"save this file" saves it instead of showing it', () => {
		const at = page({ isFile: () => true });
		at.click({ href: SIGNED, download: 'plan.png' });
		at.click({ href: SIGNED, download: '' });
		expect(at.files).toEqual([[SIGNED, { save: true, name: 'plan.png' }], [SIGNED, { save: true, name: undefined }]]);
	});

	test('mail and phone links go to the system, and a failure says so', async () => {
		const at = page({ open: () => Promise.reject(new Error('no program')) });
		expect(at.click({ href: 'mailto:a@example.com' }).getAttribute('target')).toBe('_blank');
		at.click({ href: 'tel:+15550100' });
		await Bun.sleep(0);
		expect(at.opened).toEqual(['mailto:a@example.com', 'tel:+15550100']);
		expect(at.failures).toEqual(['system', 'system']);
	});

	test('a browser that did not open is told to the person', async () => {
		const at = page({ open: () => Promise.reject(new Error('no browser')) });
		at.click({ href: 'https://example.com/' });
		await Bun.sleep(0);
		expect(at.failures).toEqual(['browser']);
	});
});

describe('window.open', () => {
	test('another site goes to the browser, also with _self', () => {
		const at = page();
		expect(at.view.open('https://example.com/', '_blank', 'noopener')).toBeNull();
		expect(at.view.open(new URL('https://example.com/2'), '_self')).toBeNull();
		expect(at.opened).toEqual(['https://example.com/', 'https://example.com/2']);
		expect(at.native).toEqual([]);
	});

	test('an empty window and our own page are the original call', () => {
		const at = page();
		expect(at.view.open('', '_blank') as unknown).toBe('window');
		at.view.open('/detached?kind=server-map', 'x', 'popup');
		expect(at.native).toEqual([['', '_blank', undefined], ['/detached?kind=server-map', 'x', 'popup']]);
		expect(at.opened).toEqual([]);
	});

	test('a file is not handed over, and no viewer opens that could ask for this again', () => {
		const at = page({ isFile: () => true });
		expect(at.view.open(SIGNED, '_blank')).toBeNull();
		expect(at.files).toEqual([[SIGNED, { view: false }]]);
		expect([at.opened, at.native]).toEqual([[], []]);
	});
});

test('stopping puts everything back', () => {
	const at = page();
	at.stop();
	expect(at.listeners.size).toBe(0);
	expect(at.view.open).toBe(at.originalOpen as unknown as Window['open']);
});

describe('a save button', () => {
	test('gives what the app holds in memory to the save window, even when the address is dropped at once', async () => {
		const at = page();
		const url = at.view.URL.createObjectURL(new Blob(['words']));
		expect(at.click({ href: url, download: 'a.txt' }).cancelled).toBe(true);
		at.view.URL.revokeObjectURL(url);
		expect(at.saved[0][0]).toBe('a.txt');
		expect(await (at.saved[0][1] as Blob).text()).toBe('words');
	});
	test('works for a link that is not in the page, which no listener hears', () => {
		const at = page();
		const link = new at.view.HTMLAnchorElement() as unknown as FakeLink & { isConnected: boolean; click(): void };
		const url = at.view.URL.createObjectURL(new Blob(['x']));
		link.getAttribute = (name) => ({ href: url, download: 'b.md' })[name] ?? null;
		link.isConnected = false;
		link.click();
		expect([at.saved.length, at.native.length]).toEqual([1, 0]);
		link.getAttribute = (name) => ({ href: 'https://other.invalid/x', download: 'c' })[name] ?? null;
		link.click();
		expect([at.saved.length, at.native.length]).toEqual([1, 1]);
	});
	test('takes a picture written as data: and a file that comes with the app', async () => {
		const at = page();
		at.click({ href: 'data:text/plain;base64,aGk=', download: 'code.txt' });
		at.click({ href: '/profile-art/guide%20one.svg', download: '' });
		expect(at.saved.map(([name]) => name)).toEqual(['code.txt', 'guide one.svg']);
		expect(await (await at.saved[0][1]).text()).toBe('hi');
		expect(await (await at.saved[1][1]).text()).toBe(`${OWN}/profile-art/guide%20one.svg`);
	});
	test('takes a file of the server through the app, and never saves a start page in its place', async () => {
		const at = page({ server: 'http://127.0.0.1:41000' });
		const address = 'http://127.0.0.1:41000/api/addons/lore/file?path=a%2Fpart.bin&sig=1';
		expect(at.click({ href: address, download: 'part.bin' }).cancelled).toBe(true);
		at.view.open(address, '_blank');
		expect(at.saved.map(([name]) => name)).toEqual(['part.bin', 'part.bin']);
		expect(at.opened).toEqual([]);
		// The app answers what it does not have with its own page.
		at.click({ href: '/api/addons/lore/file', download: 'x.bin' });
		expect(at.saved.length).toBe(2);
		at.view.fetch = async () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
		at.click({ href: '/profile-art/gone.svg', download: '' });
		expect(await Promise.resolve(at.saved[2][1]).then(() => 'saved', () => 'failed')).toBe('failed');
	});
	test('leaves what is too big for the save window to the browser part', () => {
		const at = page();
		const big = Object.defineProperty(new Blob(['x']), 'size', { value: 33 * 1024 * 1024 });
		expect(at.click({ href: at.view.URL.createObjectURL(big), download: 'big' }).cancelled).toBe(false);
		expect(at.saved).toEqual([]);
	});
});

test('a file dropped where nothing takes it does not replace the app', () => {
	const at = page();
	const drop = (types: string[], defaultPrevented = false, field = false, type = 'drop') => {
		const event = { type, defaultPrevented, composedPath: () => [{ closest: () => (field ? {} : null) }], dataTransfer: { types, dropEffect: '' }, stopped: false, preventDefault() { this.stopped = true; } };
		at.listeners.get(type)!(event);
		return event.stopped;
	};
	expect([drop(['Files']), drop(['Files'], true), drop(['text/plain'])]).toEqual([true, false, false]);
	expect([drop(['text/uri-list']), drop(['text/uri-list'], false, true), drop(['Files'], false, true)]).toEqual([true, false, true]);
	expect([drop(['Files'], false, false, 'dragenter'), drop(['Files'], false, false, 'dragover')]).toEqual([true, true]);
});

test('the window leaves drag and drop to the page on every system', async () => {
	for (const name of ['tauri.conf.json', 'tauri.hosttest.conf.json']) {
		const { app } = JSON.parse(await Bun.file(new URL(`../../../src-tauri/${name}`, import.meta.url)).text());
		expect([name, app.windows[0].dragDropEnabled]).toEqual([name, false]);
	}
	// A pop-out is made in code, so it says the same there.
	expect(await Bun.file(new URL('../../../src-tauri/src/pop_out.rs', import.meta.url)).text()).toContain('.disable_drag_drop_handler()');
});
