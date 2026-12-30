import { describe, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const { isUploadAddress, openUpload, viewerFor } = await import('./openUpload');
type Deps = NonNullable<Parameters<typeof openUpload>[2]>;

const HOME = 'https://home.invalid';
const KEY = '?lk=1&le=5000&lu=2&lsi=a-b&li=3&ls=ab';

/** Everything the module does to the outside, written down. */
function world({ open = false, canShow = true, status = 200, body = 'text', most = 32 * 1024 * 1024 } = {}) {
	const did: unknown[][] = [];
	const deps: Deps = {
		server: (url) => (url.startsWith(`${HOME}/uploads/`) ? HOME : null),
		isPublic: async () => open,
		canShow: () => canShow,
		show: async (...what) => { did.push(['show', ...what]); },
		fetch: async (url) => { did.push(['fetch', url]); return new Response(body, { status }); },
		browser: async (url) => { did.push(['browser', url]); },
		save: async (name, blob) => { did.push(['save', name, blob.size]); return 'saved'; },
		most
	};
	return { did, go: (address: string, options?: Parameters<typeof openUpload>[1]) => openUpload(address, options, deps) };
}

test('which viewer a file has', () => {
	const viewers = { 'a.png': 'glance', 'a b%.MP4': 'glance', 'a.ogg': 'glance', 'a.glb': 'model', 'a.dxf': 'model', 'a.step': 'model', 'a.md': 'reader', 'a.txt': 'reader' };
	for (const [name, viewer] of Object.entries(viewers)) expect([name, viewerFor(name)]).toEqual([name, viewer]);
	for (const name of ['a.pdf', 'a.html', 'a.exe', 'a.vmd', 'png', 'a.png.sh']) expect([name, viewerFor(name)]).toEqual([name, null]);
});

describe('a file of the community', () => {
	test('shows in its viewer, which is given the plain address', async () => {
		const at = world();
		expect(await at.go(`${HOME}/uploads/a.png${KEY}`)).toBe('shown');
		expect(at.did).toEqual([['show', 'glance', `${HOME}/uploads/a.png`, 'a.png', '']]);
	});

	test('a text is read first', async () => {
		const at = world({ body: 'words' });
		expect(await at.go(`${HOME}/uploads/a.txt`)).toBe('shown');
		expect(at.did.at(-1)).toEqual(['show', 'reader', `${HOME}/uploads/a.txt`, 'a.txt', 'words']);
	});

	test('without a viewer it is saved when its address is a key', async () => {
		const at = world();
		expect(await at.go(`${HOME}/uploads/a.pdf${KEY}`)).toBe('saved');
		expect(at.did).toEqual([['fetch', `${HOME}/uploads/a.pdf`], ['save', 'a.pdf', 4]]);
	});

	test('without a viewer it opens in the browser when anybody may have it, by its plain address', async () => {
		const at = world({ open: true });
		expect(await at.go(`${HOME}/uploads/a.pdf${KEY}`)).toBe('browser');
		expect(at.did).toEqual([['browser', `${HOME}/uploads/a.pdf`]]);
	});

	test('no viewer opens where there is none, or where the person asked to save', async () => {
		const popOut = world({ canShow: false });
		expect(await popOut.go(`${HOME}/uploads/a.png`)).toBe('saved');
		const save = world({ open: true });
		expect(await save.go(`${HOME}/uploads/a.png`, { save: true, name: 'plan.png' })).toBe('saved');
		expect(await save.go(`${HOME}/uploads/a.pdf`, { save: true })).toBe('saved');
		expect(save.did.filter(([what]) => what === 'save')).toEqual([['save', 'plan.png', 4], ['save', 'a.pdf', 4]]);
	});

	test('a file that is gone is told, not saved', async () => {
		const at = world({ status: 404 });
		for (const name of ['a.pdf', 'a.txt']) expect(await at.go(`${HOME}/uploads/${name}`)).toBe('failed');
		expect(at.did.every(([what]) => what === 'fetch')).toBe(true);
	});
});

test('a key of an unknown community never reaches the browser, and only media opens', async () => {
	const at = world({ open: true });
	const file = (name: string) => `https://other.invalid/uploads/${name}${KEY}`;
	expect(await at.go(file('a.png'))).toBe('shown');
	for (const name of ['a.pdf', 'a.txt', 'a.glb']) expect(await at.go(file(name))).toBe('saved');
	expect(at.did.some(([what]) => what === 'browser')).toBe(false);
});

test('only an address of a file counts as a key, and a stranger saves nothing big without a question', async () => {
	expect(isUploadAddress(new URL(`https://other.invalid/uploads/a.pdf${KEY}`))).toBe(true);
	expect(isUploadAddress(new URL(`https://other.invalid/page${KEY}`))).toBe(false);
	const at = world({ body: 'x'.repeat(33 * 1024 * 1024) });
	expect(await at.go(`https://other.invalid/uploads/a.pdf${KEY}`)).toBe('failed');
	expect(await at.go(`${HOME}/uploads/a.pdf`)).toBe('saved');
	// On Android the share sheet asks for a file of any size.
	const phone = world({ body: 'x'.repeat(33 * 1024 * 1024), most: Infinity });
	expect(await phone.go(`https://other.invalid/uploads/a.pdf${KEY}`)).toBe('saved');
});

test('an error is told without its address', async () => {
	const at = world();
	const written: unknown[] = [];
	const before = console.error;
	console.error = (...line) => { written.push(line); };
	expect(await openUpload(`${HOME}/uploads/a.pdf${KEY}`, {}, { ...({} as Deps), server: () => HOME, isPublic: () => Promise.reject(new Error(KEY)), canShow: () => true })).toBe('failed');
	console.error = before;
	expect([written, at.did]).toEqual([[], []]);
});
