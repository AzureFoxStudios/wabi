import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/**
 * The real service worker (static/sw.js) on a small stand-in for a phone: its storage outlives a
 * worker, its server changes versions, loses the signal and goes behind a sign-in page.
 */
const source = readFileSync(new URL('../../../static/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://wabi.test';
const LATE = 14 * 24 * 60 * 60 * 1000;

class Page {
	status: number; ok: boolean; type: string; url: string; headers: Headers;
	constructor(readonly body = '', init: { status?: number; headers?: Record<string, string>; kind?: string; url?: string } = {}) {
		this.status = init.status ?? 200;
		this.ok = this.status >= 200 && this.status < 300;
		this.type = init.kind ?? 'default';
		this.url = init.url ?? '';
		this.headers = new Headers(init.headers);
	}
	async text() { return this.body; }
	clone() { return new Page(this.body, { status: this.status, headers: Object.fromEntries(this.headers), kind: this.type, url: this.url }); }
}
const path = (asked: string | { url: string }) => new URL(typeof asked === 'string' ? asked : asked.url, ORIGIN).pathname;

function phone() {
	const stores = new Map<string, Map<string, Page>>();
	const told: { type: string; version?: string }[] = [];
	const asked: string[] = [];
	const server = {
		version: 'one', breaks: 0, assets: ['a.js', 'same.js'], signal: true, silent: false,
		/** Answers instead of the page, like a sign-in page in front of the server. */
		inFront: null as Page | null,
		/** The signal ends after this many files. */
		endsAfter: Infinity,
		/** The community has an address of its own (WABI_COMMUNITY_PATH). */
		place: null as string | null
	};
	const disk = { full: false };
	/** What the page says about the line, and until when. */
	const line = { says: '', until: 0 };
	const waits: number[] = [];
	let now = 1_800_000_000_000;
	const open = async (name: string) => {
		if (!stores.has(name)) stores.set(name, new Map());
		const store = stores.get(name)!;
		return {
			match: async (key: string | { url: string }) => store.get(path(key))?.clone(),
			put: async (key: string | { url: string }, value: Page) => {
				if (disk.full) throw new Error('QuotaExceededError');
				store.set(path(key), value.clone());
			},
			delete: async (key: string | { url: string }) => store.delete(path(key)),
			keys: async () => [...store.keys()].map((key) => ({ url: ORIGIN + key }))
		};
	};
	const caches = {
		open, keys: async () => [...stores.keys()], has: async (name: string) => stores.has(name), delete: async (name: string) => stores.delete(name),
		match: async (key: string) => { for (const store of stores.values()) { const kept = store.get(path(key)); if (kept) return kept.clone(); } }
	};
	const placePath = (at: string) => at.replace(/\/+$/, '').toLowerCase() || '/';
	const isStartPage = (wanted: string) => placePath(wanted) === '/' || (server.place !== null && placePath(wanted) === placePath(server.place));
	const fetch = async (request: { url: string }): Promise<Page> => {
		const wanted = path(request);
		asked.push(wanted);
		if (server.silent) return new Promise(() => {});
		if (!server.signal || server.endsAfter-- <= 0) throw new Error('no signal');
		if (isStartPage(wanted) && server.inFront) return server.inFront.clone();
		if (isStartPage(wanted)) return new Page(`${server.place ? `window.__WABI_PLACE__ = "${server.place}";` : ''}<meta name="theme-color" content="#101315" data-wabi-theme-color /><meta name="wabi-breaks-older" content="${server.breaks}" /><meta name="wabi-version" content="${server.version}" />`, { headers: { 'content-type': 'text/html' }, kind: 'basic', url: `${ORIGIN}/` });
		if (wanted.startsWith('/_app/') && !server.assets.includes(wanted.split('/').pop()!)) return new Page('gone', { status: 404, kind: 'basic' });
		return new Page(`${wanted} of ${server.version}`, { headers: { 'content-type': 'text/javascript' }, kind: 'basic', url: ORIGIN + wanted });
	};

	/** The worker the server hands out now. Each one starts without a memory of its own. */
	function worker(version = server.version, breaks = server.breaks, active: object | null = null) {
		const handlers = new Map<string, (event: any) => void>();
		const listeners: ((event: { data: string }) => void)[] = [];
		const code = source.replace("const BUILD_ID = 'unversioned';", `const BUILD_ID = '${version}';`)
			.replace('const BREAKS_OLDER = 0;', `const BREAKS_OLDER = ${breaks};`)
			.replace('const APP_PRECACHE_URLS = [];', `const APP_PRECACHE_URLS = ${JSON.stringify(server.assets.map((name) => `/_app/immutable/${name}`))};`);
		class Clock extends Date { static now() { return now; } }
		vm.runInNewContext(code, {
			self: {
				location: { origin: ORIGIN }, registration: { active }, skipWaiting: async () => {},
				clients: { claim: async () => {}, matchAll: async () => [{ postMessage: (message: { type: string }) => told.push(message) }] },
				addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler)
			},
			caches, fetch, URL, Headers, Response: Page, Date: Clock, Promise,
			Request: class { url: string; constructor(url: string) { this.url = new URL(url, ORIGIN).href; } },
			BroadcastChannel: class { set onmessage(hear: (event: { data: string }) => void) { listeners.push(hear); } },
			// Waiting takes no time here, but the clock goes on, and the page says each second what it does.
			// The ten seconds a start waits for the server only run out when it is silent.
			setTimeout: (run: () => void, ms: number) => {
				if (ms === 10_000 && !server.silent) return;
				waits.push(ms);
				setTimeout(() => {
					now += ms;
					if (now < line.until) for (const hear of listeners) hear({ data: line.says });
					run();
				}, 0);
			}
		});
		const send = async (name: string, event: Record<string, unknown> = {}) => {
			const work: Promise<unknown>[] = [];
			let answer: Promise<Page> | undefined;
			handlers.get(name)!({ ...event, waitUntil: (part: Promise<unknown>) => work.push(part), respondWith: (value: Promise<Page>) => { answer = value; } });
			const page = await answer;
			if (!server.silent) await Promise.all(work);
			return page;
		};
		return {
			install: async () => { await send('install'); await send('activate'); },
			open: (at = '/', resultingClientId?: string) => send('fetch', { resultingClientId, request: { url: ORIGIN + at, method: 'GET', mode: 'navigate' } }),
			file: (name: string) => send('fetch', { request: { url: `${ORIGIN}/_app/immutable/${name}`, method: 'GET', mode: 'cors' } }),
			/** What a page of this version hears when it asks what it missed. */
			async news(which: string) {
				const heard: { type: string; version?: string }[] = [];
				await send('message', { data: { type: 'wabi-which', version: which }, source: { postMessage: (message: { type: string }) => heard.push(message) } });
				return heard;
			},
			started: (which = version, opening = false, id?: string) => send('message', { data: { type: 'wabi-started', version: which, opening }, source: id ? { id } : undefined }),
			async start(at = '/', opening = false) { const page = await this.open(at); await this.started(version, opening); return versionOf(page); }
		};
	}
	return { server, worker, told, asked, stores, disk, line, waits, clock: () => now, later: (ms: number) => { now += ms; } };
}
const versionOf = (page: Page | undefined) => /wabi-version" content="(\w+)"/.exec(page?.body ?? '')?.[1] ?? page?.body;

async function withVersionOne() {
	const here = phone(), first = here.worker();
	await first.install();
	return { ...here, first };
}

test('Wabi opens from the phone, with and without a signal', async () => {
	const { first, server, asked } = await withVersionOne();
	asked.length = 0;
	expect(await first.start('/?invite=abc')).toBe('one');
	expect(asked).toEqual(['/']); // only the question behind it
	server.signal = false;
	expect(await first.start()).toBe('one');
	server.signal = true;
	server.silent = true; // "connected", and nothing comes
	expect(await first.start()).toBe('one');
});

test('a new version comes behind the old one, and what did not change is not fetched again', async () => {
	const { first, server, worker, asked, told, stores } = await withVersionOne();
	Object.assign(server, { version: 'two', assets: ['b.js', 'same.js'] });
	expect(await first.start()).toBe('one');
	asked.length = 0;
	const second = worker();
	await second.install();
	expect(asked).toContain('/_app/immutable/b.js');
	expect(asked).not.toContain('/_app/immutable/same.js');
	expect(told).toContainEqual({ type: 'wabi-version', version: 'two' });
	expect(await second.start()).toBe('two');
	// A tab from before may still ask for a file of its own version.
	expect(stores.has('app-assets-one')).toBe(true);
});

test('an update that is cut off leaves the version before whole, and goes on from there', async () => {
	const { first, server, worker, asked } = await withVersionOne();
	Object.assign(server, { version: 'two', assets: ['b.js', 'c.js', 'd.js'], endsAfter: 2 });
	const second = worker();
	await expect(second.install()).rejects.toThrow('no signal');
	server.signal = false;
	expect(await first.start()).toBe('one');
	Object.assign(server, { signal: true, endsAfter: Infinity });
	asked.length = 0;
	await second.install();
	expect(asked).not.toContain('/_app/immutable/b.js');
	expect(await second.start()).toBe('two');
});

test('files of one version are never kept with the page of another', async () => {
	const { server, worker, first } = await withVersionOne();
	server.version = 'two';
	const second = worker();
	server.version = 'three'; // the server changed again while two was on its way
	await expect(second.install()).rejects.toThrow('another version');
	expect(await first.start()).toBe('one');
	const third = worker();
	await third.install();
	expect(await third.start()).toBe('three');
});

test('a version that does not start is not opened from the phone a second time', async () => {
	const { first, server, worker } = await withVersionOne();
	expect(versionOf(await first.open())).toBe('one'); // and never says that it runs
	server.version = 'two';
	expect(versionOf(await first.open())).toBe('two');
	// That the server's page runs says nothing about the broken copy.
	await first.started('two');
	expect(versionOf(await first.open())).toBe('two');
	server.signal = false; // better a doubtful copy than none
	expect(versionOf(await first.open())).toBe('one');
	server.signal = true;
	const second = worker();
	await second.install();
	expect(await second.start()).toBe('two');
	expect(await second.start()).toBe('two');
});

test('a worker that was stopped remembers it too', async () => {
	const { first, server, worker } = await withVersionOne();
	await first.open();
	server.version = 'two';
	expect(versionOf(await worker('one').open())).toBe('two');
});

test('after two weeks without the server the copy is only for when there is no signal', async () => {
	const { first, server, later } = await withVersionOne();
	server.signal = false;
	later(LATE - 1);
	expect(await first.start()).toBe('one');
	later(2);
	server.signal = true;
	server.version = 'two';
	expect(await first.start()).toBe('two');
	server.silent = true;
	expect(await first.start()).toBe('one');
});

test('after two weeks away the same version opens from the phone again, once the server has shown it', async () => {
	const { first, server, later } = await withVersionOne();
	later(LATE + 1);
	expect(await first.start()).toBe('one'); // from the server
	server.inFront = new Page('not from the phone', { kind: 'basic', headers: { 'content-type': 'text/html' } });
	expect(await first.start()).toBe('one');
});

test('a screen that only the old version has is gone: the next start comes from the server', async () => {
	const { first, server, told } = await withVersionOne();
	Object.assign(server, { version: 'two', assets: ['b.js', 'same.js'] });
	expect((await first.file('viewer.js'))?.status).toBe(404);
	expect(told.at(-1)).toEqual({ type: 'wabi-too-old' });
	expect(await first.start()).toBe('two');
});

test('an update overtaken by the next one does not count as the version before', async () => {
	const { server, worker, stores } = await withVersionOne();
	Object.assign(server, { version: 'two', assets: ['b.js', 'c.js'], endsAfter: 1 });
	await expect(worker().install()).rejects.toThrow('no signal');
	Object.assign(server, { version: 'three', assets: ['d.js'], endsAfter: Infinity });
	await worker().install();
	expect([stores.has('app-assets-one'), stores.has('app-assets-two')]).toEqual([true, false]);
});

test('going back to a version this device had before starts without its old notes', async () => {
	const { first, server, worker, stores } = await withVersionOne();
	await first.open(); // never said that it runs
	server.version = 'two';
	await worker().install();
	server.version = 'one';
	await worker().install();
	expect([...stores.get('shell-cache-one')!.keys()]).not.toContain('/.wabi-opened');
});

test('a server that no longer speaks with this version says so once, and is asked first until it is replaced', async () => {
	const { first, server, worker, told } = await withVersionOne();
	Object.assign(server, { version: 'two', breaks: 1 });
	expect(await first.start()).toBe('one');
	expect(told.map((message) => message.type)).toContain('wabi-too-old');
	for (let start = 0; start < 3; start++) expect(await first.start()).toBe('two');
	const second = worker();
	await second.install();
	expect(await second.start()).toBe('two');
	expect(told.filter((message) => message.type === 'wabi-too-old').length).toBe(1);
});

test('a sign-in page in front of the server gets its turn, and is never kept', async () => {
	const { first, server } = await withVersionOne();
	server.inFront = new Page('', { status: 0, kind: 'opaqueredirect' });
	expect(await first.start()).toBe('one');
	expect((await first.open())?.type).toBe('opaqueredirect');
	expect((await first.open())?.type).toBe('opaqueredirect');
	server.inFront = null;
	expect(await first.start()).toBe('one');
	expect(await first.start()).toBe('one');
	server.signal = false;
	expect(await first.start()).toBe('one');
});

test('while the server is away its proxy does not get in the way', async () => {
	const { first, server } = await withVersionOne();
	await first.open(); // now it asks first
	server.inFront = new Page('Bad Gateway', { status: 502, kind: 'basic', headers: { 'content-type': 'text/html' } });
	expect(versionOf(await first.open())).toBe('one');
});

test('a sign-in page that comes as an ordinary page is noticed as well', async () => {
	const { first, server, told } = await withVersionOne();
	server.inFront = new Page('<title>Are you human?</title>', { kind: 'basic', headers: { 'content-type': 'text/html' } });
	expect(await first.start()).toBe('one');
	expect(told.at(-1)?.type).toBe('wabi-sign-in-first');
	expect((await first.open())?.body).toContain('human');
	expect((await first.open())?.body).toContain('human');
	server.inFront = null;
	expect(await first.start()).toBe('one');
	expect(await first.news('one')).toEqual([]);
});

test('a page that was not listening yet hears it when it asks', async () => {
	const { first, server, worker } = await withVersionOne();
	expect(await first.news('one')).toEqual([]);
	Object.assign(server, { version: 'two', breaks: 1 });
	await first.start();
	expect(await first.news('one')).toEqual([{ type: 'wabi-too-old' }]);
	// The page of the server is newer than this worker: nothing to offer.
	expect(await first.news('two')).toEqual([]);
	const second = worker();
	await second.install();
	expect(await second.news('one')).toEqual([{ type: 'wabi-version', version: 'two' }]);
	expect(await second.news('two')).toEqual([]);
});

test('where nothing can be written any more, the server is asked, since nobody would notice a broken copy', async () => {
	const { first, server, disk } = await withVersionOne();
	disk.full = true;
	server.version = 'two';
	expect(versionOf(await first.open())).toBe('two');
	server.signal = false;
	expect(versionOf(await first.open())).toBe('one');
});

test('an update lets the start and a call go first, but not a page that never gets done', async () => {
	const { server, worker, line, waits, clock } = await withVersionOne();
	const update = async (version: string, says: string, seconds: number) => {
		Object.assign(server, { version, assets: [`${version}.js`] });
		Object.assign(line, { says, until: clock() + seconds * 1000 });
		waits.length = 0;
		const began = clock();
		await worker(version, 0, {}).install();
		return (clock() - began) / 1000;
	};
	expect(await update('two', '', 0)).toBe(8);
	expect(await update('three', 'busy', 20)).toBeGreaterThanOrEqual(20);
	// Firefox stops a worker after a minute, and the files have to come in what is left of it.
	expect(await update('four', 'busy', 100_000)).toBeLessThan(35);
	expect(await update('five', 'call', 200)).toBeGreaterThanOrEqual(200);
});

test('other pages always come from the server', async () => {
	const { first, asked } = await withVersionOne();
	asked.length = 0;
	await first.open('/connect-ai?x=1');
	expect(asked).toEqual(['/connect-ai']);
});

test('a community with an address of its own opens from the phone there as well', async () => {
	const here = phone();
	here.server.place = '/test';
	const first = here.worker();
	await first.install();
	here.server.signal = false;
	for (const at of ['/test', '/test/', '/', '/?invite=abc']) expect(await first.start(at)).toBe('one');
	here.server.signal = true;
	here.asked.length = 0;
	await first.open('/tests');
	await first.open('/privacy');
	expect(here.asked.filter((path) => path !== '/')).toEqual(['/tests', '/privacy']);
	// A copy that never says it runs is not opened a second time, under either address.
	await first.open('/test');
	here.server.version = 'two';
	expect(versionOf(await first.open('/test'))).toBe('two');
});

test('a place enabled or renamed after the copy was made is learned when the community answers', async () => {
	const here = phone();
	const first = here.worker();
	await first.install(); // the copy was made while the community was at "/"
	here.server.place = '/test';
	here.asked.length = 0;
	expect(versionOf(await first.open('/Test'))).toBe('one');
	expect(here.asked).toContain('/Test');
	expect(here.asked).toContain('/');
	const copy = () => here.stores.get('shell-cache-one')!.get('/')!;
	expect(copy().body).toContain('window.__WABI_PLACE__ = "/test";');
	// Without a signal, the community opens from that copy now.
	here.server.signal = false;
	expect(await first.start('/test/')).toBe('one');
	// The server gives the community another address; visiting it online updates the copy again.
	here.server.signal = true;
	here.server.place = '/other';
	expect(versionOf(await first.open('/Other/'))).toBe('one');
	expect(copy().body).toContain('window.__WABI_PLACE__ = "/other";');
	here.server.signal = false;
	expect(await first.start('/other')).toBe('one');
});

test('an opening page that runs does not make a broken community copy eligible again', async () => {
	const here = phone();
	here.server.place = '/test';
	const first = here.worker();
	await first.install();
	// The community was opened from the copy and never said that it runs.
	expect(versionOf(await first.open('/test'))).toBe('one');
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened')).toBe(true);
	// The opening page opens and runs.
	expect(versionOf(await first.open('/'))).toBe('one');
	await first.started('one', true);
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened-opening')).toBe(false);
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened')).toBe(true);
	// So the broken community copy is still not opened a second time without asking the server.
	here.server.version = 'two';
	expect(versionOf(await first.open('/test'))).toBe('two');
});

test('the installed app clears its own root navigation marker when it opens the community', async () => {
	const here = phone();
	here.server.place = '/test';
	const first = here.worker();
	await first.install();
	const shell = here.stores.get('shell-cache-one')!;
	await first.open('/test', 'community-tab');
	await first.open('/', 'installed-app');
	await first.started('one', false, 'installed-app');
	expect(shell.has('/.wabi-opened-opening')).toBe(false);
	expect(shell.has('/.wabi-opened')).toBe(true);
});

test.each([
	{ place: null, address: '/', opening: false, marker: '/.wabi-opened' },
	{ place: '/test', address: '/', opening: true, marker: '/.wabi-opened-opening' },
	{ place: '/test', address: '/test', opening: false, marker: '/.wabi-opened' },
])('a successful retry at $address clears the previous navigation marker $marker', async ({ place, address, opening, marker }) => {
	const here = phone();
	here.server.place = place;
	const first = here.worker();
	await first.install();
	const shell = here.stores.get('shell-cache-one')!;
	await first.open(address, 'previous');
	await first.open(address, 'retry');
	expect(shell.get(marker)?.body).toBe('previous');
	await first.started('one', opening, 'retry');
	expect(shell.has(marker)).toBe(false);
});

test('choosing a community while the opening page waits on a line does not wait ten seconds', async () => {
	const here = phone();
	here.server.place = '/test';
	const first = here.worker();
	await first.install();
	here.server.silent = true;
	expect(versionOf(await first.open('/'))).toBe('one');
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened-opening')).toBe(true);
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened')).toBe(false);
	// A community that runs says so for the community copy, not for the opening page.
	await first.started('one', false);
	expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened-opening')).toBe(true);
	const quick = await Promise.race([
		first.open('/test'),
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error('waited for the line')), 100))
	]);
	expect(versionOf(quick)).toBe('one');
	expect(here.waits).not.toContain(10_000);
});

test('the case and trailing slash of the community address are the same place', async () => {
	const here = phone();
	here.server.place = '/test';
	const first = here.worker();
	await first.install();
	for (const at of ['/Test', '/test/']) {
		here.server.silent = true;
		const quick = await Promise.race([
			first.open(at),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error('waited for the line')), 100))
		]);
		expect(versionOf(quick)).toBe('one');
		expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened')).toBe(true);
		expect(here.stores.get('shell-cache-one')!.has('/.wabi-opened-opening')).toBe(false);
		await first.started('one', false);
	}
	// Online visits refresh the two-week mark under either spelling too.
	for (const at of ['/Test', '/test/']) {
		here.server.silent = false;
		here.server.signal = true;
		here.later(LATE + 1);
		expect(versionOf(await first.open(at))).toBe('one');
		const seen = Number(await here.stores.get('shell-cache-one')!.get('/.wabi-seen')!.text());
		expect(seen).toBe(here.clock());
	}
});
