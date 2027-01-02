import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { connected, socket } from './socketConnectionState';
let respond: (url: string, init?: RequestInit) => Promise<Response>;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'fixture-token', onAuthSessionCleared: () => () => {} }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://fixture.invalid' }));
type Person = { dbUserId: number; username: string };
const users = writable<Person[]>([]), serverMembers = writable<Person[]>([]);
mock.module('$lib/socket', () => ({ users, serverMembers }));
mock.module('./api/channelAccess', () => ({ fetchChannel: (_channel: string, url: string, init?: RequestInit) => respond(url, init) }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => {}, onContextChanged: () => () => {}, onRevoked: () => () => {} } }));
const { createWikiWorkspace } = await import('./wikiStore');
const { ROOM_CHANGED, watchRoom } = await import('./roomChanges');

const page = (pageId: string, body: string, updatedAtMicros = 1) => ({ pageId, channelId: 'wiki', title: pageId, body, updatedAtMicros, createdAtMicros: 1, authorUserId: 2, isDeleted: false, parentPageId: '', slug: pageId, orderIndex: 0 });
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
let pages = [page('soil', 'Clay')];
let revisions: { revisionId: string }[] = [];
const serve = (url: string) => json(url.endsWith('/revisions') ? { revisions } : { pages });
const free = () => false;

async function open() {
	pages = [page('soil', 'Clay')]; revisions = [];
	respond = serve;
	const w = createWikiWorkspace();
	await w.loadWiki('wiki');
	await w.loadRevisions('wiki', 'soil');
	return w;
}
const bodies = (w: Awaited<ReturnType<typeof open>>) => get(w.wikiPagesStore).map((p) => p.body);

test('an open page shows somebody else\'s edit and its version count, with no loading state', async () => {
	const w = await open();
	const loading: boolean[] = [];
	const versions: number[] = [];
	w.wikiLoadingStore.subscribe((now) => loading.push(now));
	w.wikiRevisionsStore.subscribe((now) => versions.push(now.length));
	pages = [page('soil', 'Clay and sand', 2), page('beans', 'Sow in May')];
	revisions = [{ revisionId: 'r1' }];
	expect(await w.refresh('wiki', () => 'soil', free)).toBe(true);
	expect(bodies(w)).toEqual(['Clay and sand', 'Sow in May']);
	expect(loading).toEqual([false]);
	expect(versions).toEqual([0, 1]);
	w.dispose();
});

// GOOD TEST. Caught: wiki history said "User #19" for everyone who was away, so for every bot.
//   Fixed in f46ac9986. It was found in the real app by scripts/ai-guardrails-browser-smoke.mjs.
test('whoever wrote a page is found by name, also while they are away', () => {
	const hana = { dbUserId: 2, username: 'hana' }, bot = { dbUserId: 19, username: 'garden_bot' };
	users.set([hana]);
	serverMembers.set([hana, bot]);
	const w = createWikiWorkspace();
	expect([2, 19, 7].map((id) => w.findWikiAuthor(id)?.username)).toEqual(['hana', 'garden_bot', undefined]);
	w.dispose();
});

test('nothing new, or a failed look, leaves the page exactly as it is', async () => {
	const w = await open();
	const before = get(w.wikiPagesStore);
	await w.refresh('wiki', () => 'soil', free);
	respond = () => json({}, 500);
	await w.refresh('wiki', () => 'soil', free);
	respond = () => Promise.reject(new Error('offline'));
	await w.refresh('wiki', () => 'soil', free);
	expect(get(w.wikiPagesStore)).toBe(before);
	expect(get(w.wikiErrorStore)).toBeNull();
	w.dispose();
});

test('a page being edited is not replaced, and saving still finds out it was outdated', async () => {
	const w = await open();
	let editing = true;
	const wire = new Map<string, (payload: unknown) => void>();
	socket.set({ on: (event: string, fn: (payload: unknown) => void) => wire.set(event, fn), off: (event: string) => wire.delete(event) });
	connected.set(true);
	// Wired as WikiChannel wires it.
	const live = watchRoom({
		kind: 'wiki', channelId: () => 'wiki', busy: () => editing, gatherMs: 5,
		look: () => w.refresh('wiki', () => 'soil', () => editing)
	});
	pages = [page('soil', 'Somebody else\'s words', 2)];
	wire.get(ROOM_CHANGED)!({ channelId: 'wiki', kind: 'wiki' });
	await new Promise((done) => setTimeout(done, 30));
	expect(bodies(w)).toEqual(['Clay']);

	// The save carries the version the edit began with, so the server refuses it.
	let sent: { expectedUpdatedAtMicros?: number } = {};
	respond = (url, init) => {
		if (init?.method !== 'PUT') return serve(url);
		sent = JSON.parse(String(init.body));
		return json({}, sent.expectedUpdatedAtMicros === pages[0].updatedAtMicros ? 200 : 409);
	};
	const shown = get(w.wikiPagesStore)[0];
	expect(await w.updateWikiPage('wiki', 'soil', { expectedUpdatedAtMicros: shown.updatedAtMicros, title: shown.title, body: 'Mine' })).toBeNull();
	expect(sent.expectedUpdatedAtMicros).toBe(1);
	expect(get(w.wikiErrorStore)).toContain('Your draft is still here');

	// The change that waited appears as soon as the editor closes.
	editing = false;
	live.settled();
	await new Promise((done) => setTimeout(done, 30));
	expect(bodies(w)).toEqual(['Somebody else\'s words']);
	live.stop(); socket.set(null); connected.set(false); w.dispose();
});

test('an edit that begins while the look is on its way is not replaced either', async () => {
	const w = await open();
	let editing = false;
	let late!: (r: Response) => void;
	respond = () => new Promise((done) => { late = done; });
	const look = w.refresh('wiki', () => 'soil', () => editing);
	await Promise.resolve();
	editing = true;
	late(new Response(JSON.stringify({ pages: [page('soil', 'newer', 2)] })));
	expect(await look).toBe(false);
	expect(bodies(w)).toEqual(['Clay']);
	w.dispose();
});

test('a slow look never takes away a page this person just wrote', async () => {
	const w = await open();
	let late!: (r: Response) => void;
	respond = (_url, init) => init?.method === 'POST' ? json(page('mine', 'My page')) : new Promise((done) => { late = done; });
	const look = w.refresh('wiki', () => null, free);
	await Promise.resolve();
	await w.createWikiPage('wiki', { title: 'mine', body: 'My page' });
	late(new Response(JSON.stringify({ pages })));
	expect(await look).toBe(false);
	expect(bodies(w)).toEqual(['Clay', 'My page']);
	w.dispose();
});

test('a wiki that failed to open recovers by itself', async () => {
	const w = await open();
	respond = () => json({}, 500);
	await w.loadWiki('wiki');
	expect(get(w.wikiErrorStore)).not.toBeNull();
	respond = serve;
	await w.refresh('wiki', () => null, free);
	expect([get(w.wikiErrorStore), bodies(w)]).toEqual([null, ['Clay']]);
	w.dispose();
});

test('the versions of a page stay on screen while they are read again, and never show on another page', async () => {
	const w = await open();
	const version = (pageId: string) => ({ revisionId: `of-${pageId}`, pageId });
	revisions = [version('soil')];
	await w.loadRevisions('wiki', 'soil');
	const seen: number[] = [];
	w.wikiRevisionsStore.subscribe((now) => seen.push(now.length));
	await w.loadRevisions('wiki', 'soil');
	expect(seen).not.toContain(0);
	revisions = [version('glaze')];
	const reading = w.loadRevisions('wiki', 'glaze');
	expect(seen.at(-1)).toBe(0);
	await reading;
	expect(seen.at(-1)).toBe(1);
	expect(get(w.historyStatus)).toBe('ready');
	w.dispose();
});

test('missing history is distinct from a first version and can be retried without hiding the page', async () => {
	const view = await open();
	respond = () => json({}, 503);
	await view.loadRevisions('wiki', 'soil');
	expect(get(view.historyStatus)).toBe('failed');
	expect(get(view.wikiErrorStore)).toBeNull();
	expect(bodies(view)).toEqual(['Clay']);
	respond = () => json({revisions: [
		{pageId: 'soil', revisionId: 'b', createdAtMicros: 2},
		{pageId: 'other', revisionId: 'private', createdAtMicros: 3},
		{pageId: 'soil', revisionId: 'a', createdAtMicros: 1}
	]});
	await view.loadRevisions('wiki', 'soil');
	expect(get(view.historyStatus)).toBe('ready');
	expect(get(view.wikiRevisionsStore).map(row => row.revisionId)).toEqual(['a', 'b']);
	view.dispose();
	expect(get(view.historyStatus)).toBe('idle');
});
