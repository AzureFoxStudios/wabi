import { beforeEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

let token: string | null = 'mira', server = 'https://wabi.test';
const cleared = new Set<(server: string) => void>(), changed = new Set<() => void>(), revoked = new Set<(event: { channelId: string }) => void>();
mock.module('$lib/authSession', () => ({
	getAuthToken: () => token,
	sameSignIn: (a: string, b: string) => a.split('/')[0] === b.split('/')[0],
	onAuthSessionCleared: (listener: any) => { cleared.add(listener); return () => {}; }
}));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server, normalizeServerUrl: (url: string) => url }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { onContextChanged: (listener: any) => changed.add(listener), onRevoked: (listener: any) => revoked.add(listener) } }));
mock.module('$lib/i18n', () => ({ _: writable((key: string, { values = {} }: any = {}) => `${key} ${values.count ?? ''}/${values.total ?? ''} ${values.gallery ?? ''}`.trim()) }));
const said: Array<{ words: string; options: any }> = [];
mock.module('$lib/toast', () => ({ toast: (words: string, options: any) => void said.push({ words, options }) }));
const went: unknown[] = [];
mock.module('$lib/navigateToRef', () => ({ navigateToRef: async (ref: unknown) => void went.push(ref) }));

/** One go of files the store was asked to send. The test says how it ends. */
interface Go { room: string; files: string[]; spoiler: boolean; takes: (name: string) => void; ends: (more?: Partial<{ refused: boolean; errors: string[] }>) => void }
let goes: Go[] = [], disposed = 0, stopped = 0;
const channels = writable<Array<{ id: string }>>([]);
mock.module('$lib/channelStore', () => ({ channels }));
mock.module('$lib/galleryStore', () => ({
	isGalleryFile: (file: File) => file.name.endsWith('.png'),
	createGalleryWorkspace: () => ({
		dispose: () => { disposed += 1; },
		stopUploads: () => { stopped += 1; },
		uploadGalleryImages: (room: string, files: File[], _name: string, spoiler: boolean, onadded: any) => new Promise((resolve) => {
			let failed = [...files], uploaded = 0;
			goes.push({
				room, files: files.map((file) => file.name), spoiler,
				takes: (name) => { failed = failed.filter((file) => file.name !== name); uploaded += 1; onadded({ id: 1 }, { attachmentName: name }); },
				ends: (more = {}) => resolve({ uploaded, failed, skipped: [], errors: [], perFileErrors: [], ...more })
			});
		})
	})
}));

const { addToGallery, dismissUploads, galleryUploads, onWorkAdded, showUploadsOf, stopUploads } = await import('./galleryUploads');
const wish = (name: string, spoiler = false) => ({ file: new File(['x'], name), spoiler });
const here = (room = 'art') => get(galleryUploads)[room];
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	changed.forEach((listener) => listener());
	token = 'mira'; server = 'https://wabi.test';
	goes = []; said.length = went.length = 0; disposed = stopped = 0;
	channels.set([{ id: 'art' }, { id: 'photos' }]);
});

test('leaving the gallery does not end it, and somebody elsewhere hears that it is done', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	expect(here().sending).toEqual({ done: 0, total: 2 });
	leave();
	goes[0].takes('a.png');
	expect(here().sending).toEqual({ done: 1, total: 2 });
	// Coming back shows how far it is.
	const again = showUploadsOf('art');
	expect(here().sending).toEqual({ done: 1, total: 2 });
	again();
	goes[0].takes('b.png'); goes[0].ends(); await settled();
	expect(said.map((one) => one.words)).toEqual(['gallery.away_all 2/2 Paintings']);
	expect([here(), disposed]).toEqual([undefined, 1]);
	said[0].options.onAction(); await settled();
	// To the gallery itself: a Project would open its board otherwise.
	expect(went).toEqual([{ kind: 'gallery', channelId: 'art' }]);
});

test('whoever was elsewhere is told about the files a gallery cannot show, and finds their names', async () => {
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png'), wish('notes.zip')]);
	for (const name of ['a.png', 'b.png']) goes[0].takes(name);
	goes[0].ends(); await settled();
	expect(said.map((one) => one.words)).toEqual(['gallery.away_some 2/3 Paintings']);
	const leave = showUploadsOf('art');
	expect(here()).toMatchObject({ skipped: ['notes.zip'], missed: [], sending: null });
	leave();
	expect([here(), disposed]).toEqual([undefined, 1]);
});

test('whoever is looking reads it on the page, and it is gone the next time', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('notes.zip')]);
	expect(here().skipped).toEqual(['notes.zip']);
	goes[0].takes('a.png'); goes[0].ends(); await settled();
	expect(here()).toMatchObject({ sending: null, ended: { done: 1, total: 2 } });
	expect(said).toEqual([]);
	leave();
	expect(here()).toBeUndefined();
});

test('what did not get through waits for another try, with its cover', async () => {
	addToGallery('art', 'Paintings', [wish('a.png', true), wish('b.png', true)]);
	goes[0].takes('a.png'); goes[0].ends({ errors: ['b.png: offline'] }); await settled();
	expect(said.map((one) => one.words)).toEqual(['gallery.away_some 1/2 Paintings']);
	const leave = showUploadsOf('art');
	const [left] = here().missed;
	expect([left.file.name, left.spoiler]).toEqual(['b.png', true]);
	addToGallery('art', 'Paintings', here().missed);
	expect(here().missed).toEqual([]);
	expect(goes[1]).toMatchObject({ files: ['b.png'], spoiler: true });
	// The same sender as before: it knows how far the file came.
	expect(disposed).toBe(0);
	goes[1].ends(); await settled();
	dismissUploads('art', 'missed');
	leave();
	expect(here()).toBeUndefined();
});

test('more files while others are on their way come after them', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	addToGallery('art', 'Paintings', [wish('c.png', true), wish('d.png')]);
	expect(here().sending).toEqual({ done: 0, total: 4 });
	expect(goes).toHaveLength(1);
	for (const name of ['a.png', 'b.png']) goes[0].takes(name);
	goes[0].ends(); await settled();
	expect(goes[1]).toMatchObject({ files: ['c.png'], spoiler: true });
	goes[1].takes('c.png'); goes[1].ends(); await settled();
	expect(goes[2]).toMatchObject({ files: ['d.png'], spoiler: false });
	goes[2].takes('d.png'); goes[2].ends(); await settled();
	expect(here().ended).toEqual({ done: 4, total: 4 });
	leave();
});

test('a no from the server ends it for the files behind as well', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png', true)]);
	goes[0].ends({ refused: true }); await settled();
	expect(goes).toHaveLength(1);
	expect([here().refused, here().missed.map(({ file }) => file.name)]).toEqual([true, ['a.png', 'b.png']]);
	leave();
	expect(here()).toBeUndefined();
	// Whoever was elsewhere finds the reason when they come.
	addToGallery('art', 'Paintings', [wish('a.png')]);
	goes[1].ends({ refused: true }); await settled();
	const back = showUploadsOf('art');
	expect([here().refused, here().missed.length]).toEqual([true, 1]);
	back();
	expect(here()).toBeUndefined();
});

test('another try while others are still going counts no file twice', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	addToGallery('art', 'Paintings', [wish('c.png')]);
	goes[0].takes('a.png'); goes[0].ends(); await settled();
	addToGallery('art', 'Paintings', here().missed);
	expect(here().sending).toEqual({ done: 1, total: 3 });
	goes[1].takes('c.png'); goes[1].ends(); await settled();
	goes[2].takes('b.png'); goes[2].ends(); await settled();
	expect(here().ended).toEqual({ done: 3, total: 3 });
	leave();
});

test('Stop keeps what is in, and the rest waits for another try', async () => {
	const leave = showUploadsOf('art');
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	addToGallery('art', 'Paintings', [wish('c.png', true)]);
	goes[0].takes('a.png');
	stopUploads('art'); stopUploads('art');
	expect([stopped, here().sending?.stopping]).toEqual([1, true]);
	goes[0].ends(); await settled();
	expect(goes).toHaveLength(1);
	expect(here()).toMatchObject({ sending: null, ended: { done: 1, total: 3 }, refused: false });
	expect(here().missed.map(({ file, spoiler }) => [file.name, spoiler])).toEqual([['b.png', false], ['c.png', true]]);
	expect(disposed).toBe(0);
	dismissUploads('art', 'missed');
	leave();
});

test('a page that nobody can see does not count as somebody looking', async () => {
	let seen = false;
	const leave = showUploadsOf('art', () => seen);
	addToGallery('art', 'Paintings', [wish('a.png')]);
	goes[0].takes('a.png'); goes[0].ends(); await settled();
	expect(said).toHaveLength(1);
	seen = true;
	addToGallery('art', 'Paintings', [wish('b.png')]);
	goes[1].takes('b.png'); goes[1].ends(); await settled();
	expect(said).toHaveLength(1);
	leave();
});

test('a room that was deleted ends it, a list that is only empty for a moment does not', async () => {
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	channels.set([]);
	expect(here()).toBeDefined();
	channels.set([{ id: 'photos' }]);
	expect([here(), said.map((one) => one.words)]).toEqual([undefined, ['gallery.upload_cut_off 0/2']]);
});

test('two galleries do not get in each other’s way, and a work is told of in its own', async () => {
	const heard: string[] = [];
	const stop = onWorkAdded((room, _album, entry) => heard.push(`${room}: ${entry.attachmentName}`));
	addToGallery('art', 'Paintings', [wish('a.png')]);
	addToGallery('photos', 'Photos', [wish('b.png')]);
	goes[1].takes('b.png'); goes[0].takes('a.png');
	expect(heard).toEqual(['photos: b.png', 'art: a.png']);
	revoked.forEach((listener) => listener({ channelId: 'photos' }));
	expect([here('photos'), here('art')?.sending]).toEqual([undefined, { done: 1, total: 1 }]);
	stop();
});

test('signing out ends it, says so, and leaves nothing for the next person', async () => {
	addToGallery('art', 'Paintings', [wish('a.png'), wish('b.png')]);
	goes[0].takes('a.png');
	cleared.forEach((listener) => listener('https://other.test'));
	expect(here()).toBeDefined();
	cleared.forEach((listener) => listener(server));
	expect(said.map((one) => one.words)).toEqual(['gallery.upload_cut_off 1/2']);
	expect([here(), disposed]).toEqual([undefined, 1]);
	goes[0].ends(); await settled();
	expect(said).toHaveLength(1);
});

test('somebody else on the same device does not find what waited, but a fresh token is still the same person', async () => {
	addToGallery('art', 'Paintings', [wish('a.png')]);
	goes[0].ends(); await settled();
	token = 'mira/later';
	showUploadsOf('art')();
	expect(here().missed).toHaveLength(1);
	token = 'jonas';
	showUploadsOf('art')();
	expect(here()).toBeUndefined();
	addToGallery('art', 'Paintings', [wish('b.png')]);
	goes[1].ends(); await settled();
	server = 'https://other.test';
	showUploadsOf('art')();
	expect(here()).toBeUndefined();
});
