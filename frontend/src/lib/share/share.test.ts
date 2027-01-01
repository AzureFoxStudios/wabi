import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { get } from 'svelte/store';
import { KEEP_SHARED_MS, MAX_SHARED_FILES, MAX_SHARED_ITEMS, SHARED_DB, SHARED_STORE, SHARE_PARAM, claimShared, neverACommand, sharedText, sortShared, takeShareResult, usableFiles, type SharedItem } from './sharedInbox';
import { sharedIntoRoom, takeSharedIntoRoom } from './sharedIntoRoom';
import { leavable, shareOut, type ShareOut, type ShareOutParts } from './shareOut';
import { enforcePreviewBudget } from '$lib/components/chat/fileHandlers';
import { buildMessageMenu } from '$lib/components/messageContextMenuItems';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const item = (patch: Partial<SharedItem> = {}): SharedItem => ({ id: 'a', at: 1000, title: '', text: '', url: '', files: [], ...patch });
const failure = (name: string) => Object.assign(new Error(name), { name });

describe('what another app shares in', () => {
	const worker = read('../../../static/sw.js');

	/** The real service worker, with a database that remembers what was put in it. */
	function serviceWorker(works = true) {
		const handlers = new Map<string, (event: unknown) => void>();
		const kept: SharedItem[] = [], fetched: string[] = [], opened: string[] = [];
		const indexedDB = {
			open(name: string) {
				opened.push(name);
				const change: Record<string, any> = { error: new Error('full'), objectStore: (store: string) => { opened.push(store); return { put: (value: SharedItem) => kept.push(value) }; } };
				const opening: Record<string, any> = { result: { transaction: () => { queueMicrotask(() => (works ? change.oncomplete() : change.onabort())); return change; }, close() {} } };
				queueMicrotask(() => opening.onsuccess());
				return opening;
			}
		};
		vm.runInNewContext(worker, {
			self: { location: { origin: 'https://wabi.test' }, addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler) },
			URL, Response, crypto, indexedDB, Date, queueMicrotask,
			fetch: async (request: { url: string }) => { fetched.push(request.url); return new Response('page'); },
			caches: { open: async () => ({ put: async () => {}, match: async () => undefined }) }
		});
		const send = async (url: string, form: FormData, extra: Record<string, unknown> = {}) => {
			let answer: Promise<Response> | undefined;
			handlers.get('fetch')!({ request: { url, method: 'POST', mode: 'navigate', destination: 'document', formData: async () => form, ...extra }, respondWith: (value: Promise<Response>) => { answer = value; } });
			return answer && await answer;
		};
		return { kept, fetched, opened, send };
	}
	function form(entries: [string, string | File][]): FormData {
		const data = new FormData();
		for (const [name, value] of entries) data.append(name, value);
		return data;
	}

	test('the manifest offers the page the service worker answers, for text, links and files', () => {
		const { share_target: target } = JSON.parse(read('../../../static/manifest.webmanifest'));
		expect(target).toMatchObject({ action: `/?${SHARE_PARAM}=1`, method: 'POST', enctype: 'multipart/form-data' });
		expect(target.params).toMatchObject({ title: 'title', text: 'text', url: 'url' });
		expect(target.params.files[0].name).toBe('files');
		for (const kind of ['image/*', 'video/*', 'text/*', 'application/*']) expect(target.params.files[0].accept).toContain(kind);
	});

	test('it is kept on the device, never sent to the server, and the page is told which one', async () => {
		const sw = serviceWorker();
		const response = await sw.send('https://wabi.test/?wabiShare=1', form([['title', 'T'], ['text', 'hello'], ['files', new File(['x'], 'a.png', { type: 'image/png' })], ['files', new File(['y'], 'b.mp4', { type: 'video/mp4' })]]));
		expect(sw.fetched).toEqual([]);
		expect(sw.kept).toHaveLength(1);
		expect(sw.kept[0]).toMatchObject({ title: 'T', text: 'hello', url: '' });
		expect(sw.kept[0].files.map((file) => file.name)).toEqual(['a.png', 'b.mp4']);
		expect(sw.opened).toEqual([SHARED_DB, SHARED_STORE]);
		expect(response?.status).toBe(303);
		expect(response?.headers.get('location')).toBe(`https://wabi.test/?${SHARE_PARAM}=${sw.kept[0].id}`);
	});

	test('when it cannot be kept, or arrives in a frame, the page says it is lost', async () => {
		const full = serviceWorker(false);
		expect((await full.send('https://wabi.test/?wabiShare=1', form([['text', 'x']])))?.headers.get('location')).toEndWith('=failed');
		const framed = serviceWorker();
		expect((await framed.send('https://wabi.test/?wabiShare=1', form([['text', 'x']]), { destination: 'iframe' }))?.headers.get('location')).toEndWith('=failed');
		expect(framed.kept).toEqual([]);
	});

	test('the address says once how it ended, and nothing else of it is lost', () => {
		const seen: string[] = [];
		const view = (href: string) => ({ location: { href } as Location, history: { state: null, replaceState: (_s: unknown, _t: string, to: string) => seen.push(to) } as unknown as History });
		expect(takeShareResult(view('https://wabi.test/?a=1#x'))).toBeNull();
		expect(takeShareResult(view(`https://wabi.test/?a=1&wabiShare=${crypto.randomUUID()}#x`))).toBe('kept');
		expect(takeShareResult(view('https://wabi.test/?wabiShare=1'))).toBe('lost');
		expect(takeShareResult(view('https://wabi.test/?wabiShare=failed'))).toBe('lost');
		expect(seen).toEqual(['/?a=1#x', '/', '/']);
	});

	test('it is kept for a day, and no more than a few wait', () => {
		const now = 10 * KEEP_SHARED_MS;
		const old = item({ id: 'old', at: now - KEEP_SHARED_MS });
		const many = Array.from({ length: MAX_SHARED_ITEMS + 1 }, (_, index) => item({ id: String(index), at: now - 100 + index }));
		const { keep, drop } = sortShared([...many, old], now);
		expect(keep.map(({ id }) => id)).toEqual(['1', '2', '3', '4', '5']);
		expect(drop.map(({ id }) => id).sort()).toEqual(['0', 'old']);
	});

	test('words and address are said once, the title first', () => {
		expect(sharedText({ title: 'News', text: 'Look: https://a.example/x', url: 'https://a.example/x' })).toBe('News\nLook: https://a.example/x');
		expect(sharedText({ title: 'News', text: '', url: 'https://a.example/x' })).toBe('News\nhttps://a.example/x');
		expect(sharedText({ title: 'Look', text: 'Look here', url: '' })).toBe('Look here');
	});

	test('shared words are never a command', () => {
		expect(neverACommand('/clear all')).toBe('> /clear all');
		expect(neverACommand('  /clear')).toBe('> /clear');
		expect(neverACommand('see /etc')).toBe('see /etc');
	});

	test('files that cannot go are named, not dropped in silence', () => {
		const files = Array.from({ length: MAX_SHARED_FILES + 1 }, (_, index) => new File(['x'], `${index}.txt`));
		const huge = Object.defineProperty(new File(['x'], 'huge.mov'), 'size', { value: 2 ** 31 });
		expect(usableFiles({ files: [huge, ...files] })).toEqual({ files: files.slice(0, MAX_SHARED_FILES), left: ['huge.mov', `${MAX_SHARED_FILES}.txt`] });
	});

	test('what one account has seen is never shown to the next', () => {
		const saved = new Map<string, string>();
		const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } };
		const first = item({ id: 'first' }), later = item({ id: 'later' });
		expect(claimShared([first], 'server 1', storage)).toEqual({ mine: [first], others: [], waiting: [] });
		// The page looks before the items are read, too.
		claimShared([], 'server 2', storage);
		expect(claimShared([first, later], 'server 2', storage)).toEqual({ mine: [later], others: [first], waiting: [] });
		expect(claimShared([later], 'server 2', storage)).toEqual({ mine: [later], others: [], waiting: [] });
	});

	test('what an account of another server has seen waits there and is not deleted', () => {
		const saved = new Map<string, string>();
		const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } };
		const first = item({ id: 'first' });
		claimShared([first], 'https://a.example 1', storage);
		// The same account number, but another server.
		expect(claimShared([first], 'https://b.example 1', storage)).toEqual({ mine: [], others: [], waiting: [first] });
		expect(claimShared([first], 'https://a.example 1', storage)).toEqual({ mine: [first], others: [], waiting: [] });
	});

	test('a message box takes all of it or gives it back', () => {
		const composer = read('../components/chat/ChatComposer.svelte');
		expect(composer).toMatch(/if \(!operationCurrent\(\)\) \{ shared\.back\(\); return; \}/);
		expect(composer).toMatch(/onDestroy\(\(\) => \{\s*sharedOnItsWay\?\.back\(\)/);
	});

	test('only the message box of the chosen room takes it, once', () => {
		const shared = { id: 'a', channelId: 'room', text: 'x', files: [], taken: () => {}, back: () => {} };
		sharedIntoRoom.set(shared);
		expect(takeSharedIntoRoom('a', 'other')).toBeNull();
		expect(takeSharedIntoRoom('a', 'room')).toBe(shared);
		expect(takeSharedIntoRoom('a', 'room')).toBeNull();
		expect(get(sharedIntoRoom)).toBeNull();
	});
});

describe('what goes out to another app', () => {
	const signed = 'https://wabi.test/uploads/pic.png?lk=1&le=9999999999&ls=secret';
	function parts(open: ShareOutParts['open'], again = true) {
		const done: string[] = [];
		return { done, parts: { open, askAgain: async () => { done.push('asked'); return again; }, copy: async (text: string) => { done.push(`copy ${text}`); }, save: (file: File) => { done.push(`save ${file.name}`); } } };
	}

	test('a file address of the server never leaves as an address, and text loses the key', () => {
		expect(leavable({ url: signed })).toEqual({});
		expect(leavable({ url: '/uploads/pic.png' })).toEqual({});
		expect(leavable({ url: 'https://media.example/cat.gif' })).toEqual({ url: 'https://media.example/cat.gif' });
		expect(leavable({ text: `see ${signed} there`, link: 'https://wabi.test/#channel/a/message/b' })).toEqual({ text: 'see https://wabi.test/#channel/a/message/b there' });
		expect(leavable({ text: '/uploads/pic.png' })).toEqual({});
		const elsewhere = 'https://blog.example/wp-content/uploads/a.png';
		expect(leavable({ text: elsewhere, url: elsewhere })).toEqual({ text: elsewhere, url: elsewhere });
	});

	test('nothing is opened or copied when only such an address was given', async () => {
		const opened: ShareOut[] = [];
		const { parts: p, done } = parts(async (what) => { opened.push(what); });
		expect(await shareOut({ url: signed }, p)).toBe('failed');
		expect([opened, done]).toEqual([[], []]);
	});

	test('closing the share sheet is no failure and does nothing else', async () => {
		const { parts: p, done } = parts(async () => { throw failure('AbortError'); });
		expect(await shareOut({ text: 'x' }, p)).toBe('cancelled');
		expect(done).toEqual([]);
	});

	test('when the browser wants a fresh press, it is asked for once', async () => {
		let calls = 0;
		const { parts: p, done } = parts(async () => { if (++calls === 1) throw failure('NotAllowedError'); });
		expect(await shareOut({ text: 'x' }, p)).toBe('shared');
		expect(done).toEqual(['asked']);
	});

	test('without a share sheet for it, a file is saved and words are copied', async () => {
		const file = new File(['x'], 'a.zip');
		const refused = parts(async () => { throw failure('NotAllowedError'); });
		expect(await shareOut({ files: [file] }, refused.parts)).toBe('saved');
		expect(refused.done).toEqual(['asked', 'save a.zip']);
		const none = parts(null);
		expect(await shareOut({ text: 'x' }, none.parts)).toBe('copied');
		expect(none.done).toEqual(['copy x']);
	});

	test('the picture viewer shares the picture, not its address', () => {
		expect(read('../components/ImageLightbox.svelte')).not.toMatch(/navigator\.share|share\(\{ url/);
	});

	test('the message menu offers it only where there is a share sheet', () => {
		const menu = (onShareOut?: () => void) => buildMessageMenu({ t: (key) => key, isOwn: false, canEdit: false, canDelete: false, hasFile: false, canCopyText: true, isPinned: false, isPersonalPinned: false, translatorEnabled: false, quickMentionEnabled: false, personalPinsEnabled: false, onReply: () => {}, onCopyText: () => {}, onEdit: () => {}, onDelete: () => {}, onShareOut }).map(({ id }) => id);
		expect(menu()).not.toContain('share-out');
		expect(menu(() => {})).toContain('share-out');
	});
});

describe('several pictures and videos in one message', () => {
	const entry = (name: string, type: string) => ({ file: new File(['x'], name, { type }), preview: '' });

	test('keep the order they were picked in, and say how many did not fit', () => {
		const previews = [entry('v.mp4', 'video/mp4'), entry('1.jpg', 'image/jpeg'), entry('2.jpg', 'image/jpeg'), entry('w.mp4', 'video/mp4'), entry('3.jpg', 'image/jpeg')];
		const kept = enforcePreviewBudget(previews, previews.map(({ file }) => file), 2);
		expect(kept.files.map((file) => file.name)).toEqual(['v.mp4', '1.jpg', '2.jpg', 'w.mp4']);
		expect(kept.dropped).toBe(1);
	});

	test('what waits in the card stays when more come, also a photo from the camera that is already one too many', () => {
		const previews = ['1.jpg', '2.jpg', 'camera.jpg', 'new.jpg'].map((name) => entry(name, 'image/jpeg'));
		const kept = enforcePreviewBudget(previews, previews.map(({ file }) => file), 2, 3);
		expect(kept.files.map((file) => file.name)).toEqual(['1.jpg', '2.jpg', 'camera.jpg']);
		expect(kept.dropped).toBe(1);
	});
});
