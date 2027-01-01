import { afterAll, describe, expect, mock, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { get, writable } from 'svelte/store';

// Bun's mock.module registry is process-wide: a mock-heavy suite loaded
// alongside other test files poisons their imports. Here the partial
// $lib/authSession mock (plus the global fetch overwrite) broke
// galleryFeedbackStore's transitive setAuthToken import when the three
// gallery suites ran in one `bun test` process. Established repo pattern
// (messageStore.e2ee-boundary.test.ts) runs mock-heavy suites in a separate
// bun process via Bun.spawnSync. This task forbids new fixture files, so
// this file is both wrapper and fixture: without the env flag it registers
// no mocks and only spawns itself with the flag; with the flag it runs the
// real galleryStore suite fully isolated. All 12 tests still exercise the
// actual gallery store; nothing is skipped and no assertion is weakened.
const GALLERY_LIFECYCLE_FIXTURE = 'WABI_GALLERY_LIFECYCLE_FIXTURE';

if (process.env[GALLERY_LIFECYCLE_FIXTURE] !== '1') {
	test(
		'gallery workspace lifecycle runs in an isolated fixture process',
		() => {
			const self = fileURLToPath(import.meta.url);
			const result = Bun.spawnSync([process.execPath, 'test', self], {
				cwd: fileURLToPath(new URL('../../', import.meta.url)),
				env: { ...process.env, [GALLERY_LIFECYCLE_FIXTURE]: '1' },
				stdout: 'pipe',
				stderr: 'pipe'
			});
			const decode = new TextDecoder();
			const out = decode.decode(result.stdout);
			const err = decode.decode(result.stderr);
			// Surface the fixture's own counts so the parent log keeps the
			// exact per-test evidence (parent reports this wrapper as 1 pass).
			// Note: with piped stdio bun prints the summary to stderr.
			if (out.trim()) console.log(out.trim());
			if (err.trim()) console.log(err.trim());
			expect(result.exitCode, `${out}\n${err}`.trim()).toBe(0);
		},
		30_000
	);
} else {
	// ---- Controllable dependency state (read through mock closures) ----
	function jwt(sub: string, nonce: string): string {
		return `header.${btoa(JSON.stringify({ sub, nonce }))}.signature`;
	}
	let authToken: string | null = jwt('7', 'one');
	let serverUrl = 'https://wabi.example';
	const sessionClearListeners = new Set<(server: string) => void>();
	const contextListeners = new Set<() => void>();
	const revokedListeners = new Set<(event: { channelId: string }) => void>();
	let membershipDenied = false;

	const usersStore = writable<Array<{ dbUserId: number; username: string }>>([]);
	const membersStore = writable<Array<{ dbUserId: number; username: string }>>([]);

	type AlbumRow = { id: number; name: string; updatedAt: number; itemCount?: number };
	type ItemRow = {
		id: number;
		albumId: number;
		attachmentUrl: string;
		attachmentName: string;
		attachmentSize: number | null;
		attachmentMime: string | null;
		uploadedBy: number;
		uploadedAt: number;
		caption: string | null;
		spoiler?: boolean;
	};
	let albumsResult: AlbumRow[] | Error | (() => Promise<AlbumRow[]>) = [];
	let itemsImpl: (albumId: number) => Promise<{ album: AlbumRow; items: ItemRow[] }> = async () => {
		throw new Error('itemsImpl not configured');
	};
	const spoilerCalls: unknown[][] = [];
	let addedItems: Array<{ albumId: number; payload: Record<string, unknown> }> = [];
	/** Stands in for the server when it does more than just say yes to a new entry. */
	let addImpl: ((albumId: number, payload: Record<string, unknown>, wanted?: { isCurrent?: () => boolean }) => Promise<unknown>) | null = null;

	type UploadBehavior = { status: number; body: unknown } | Error;
	let uploadBehavior: UploadBehavior = {
		status: 200,
		body: { fileUrl: '/uploads/f.png', fileName: 'f.png', fileSize: 12 }
	};
	const uploadCalls: string[] = [];

	let deleteImpl: (albumId: number, itemId: number) => Promise<void>;
	let wordsImpl: (albumId: number, itemId: number, words: { name: string; caption: string | null }) => Promise<unknown> = async () => { throw new Error('not set up'); };
	mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
	mock.module('$lib/authSession', () => ({
		getAuthToken: () => authToken,
		getGuestSessionId: () => null,
		sameSignIn: (a: string, b: string) => a === b,
		authSessionGeneration: () => 0,
		onAuthSessionCleared: (fn: (server: string) => void) => {
			sessionClearListeners.add(fn);
			return () => {
				sessionClearListeners.delete(fn);
			};
		}
	}));
	mock.module('$lib/serverUrl', () => ({
		getServerUrl: () => serverUrl,
		normalizeServerUrl: (value: string) => value
	}));
	mock.module('$lib/socket', () => ({ users: usersStore, serverMembers: membersStore, currentUser: writable(null) }));
	mock.module('$lib/api', () => ({
		listMediaAlbums: async () => {
			if (albumsResult instanceof Error) throw albumsResult;
			return typeof albumsResult === 'function' ? albumsResult() : albumsResult;
		},
		listMediaAlbumItems: (token: string, albumId: number, limit: number) => itemsImpl(albumId),
		createMediaAlbum: async (token: string, payload: Record<string, unknown>) => ({
			id: 999,
			name: payload['name'],
			updatedAt: Date.now()
		}),
		addMediaAlbumItem: async (token: string, albumId: number, payload: Record<string, unknown>, wanted?: { isCurrent?: () => boolean }) => {
			if (addImpl) return addImpl(albumId, payload, wanted);
			addedItems.push({ albumId, payload });
			return { id: addedItems.length, albumId, ...payload, uploadedBy: 7, uploadedAt: Date.now() };
		},
		deleteMediaAlbumItem: (_token: string, albumId: number, itemId: number) => deleteImpl(albumId, itemId),
		setMediaAlbumItemSpoiler: async (token: string, albumId: number, itemId: number, spoiler: boolean) => {
			spoilerCalls.push([albumId, itemId, spoiler]);
			return { id: itemId, albumId, spoiler };
		},
		setMediaAlbumItemWords: (_token: string, albumId: number, itemId: number, words: { name: string; caption: string | null }) => wordsImpl(albumId, itemId, words)
	}));
	mock.module('$lib/components/chat/smallCopy', () => ({ addSmallCopy: async () => undefined, makeSmallCopy: async () => null }));
	mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
	mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'test-realm' }));
	mock.module('./groupAccess', () => ({
		captureGroupAccess: () => () => !membershipDenied,
		groupMembership: {
			realm: () => 'test-realm',
			onContextChanged: (fn: () => void) => {
				contextListeners.add(fn);
				return () => {
					contextListeners.delete(fn);
				};
			},
			onRevoked: (fn: (event: { channelId: string }) => void) => {
				revokedListeners.add(fn);
				return () => {
					revokedListeners.delete(fn);
				};
			},
			tracks: () => true,
			capture: (channelId: string) => {
				if (membershipDenied) throw new Error('Group is unavailable; reconnect to refresh membership');
				return { realm: 'test-realm', channelId, epoch: 0, generation: 0 };
			},
			current: () => !membershipDenied
		}
	}));

	// This suite owns global fetch for its upload tests. Save and restore so
	// the overwrite never leaks past this (already subprocess-isolated) file.
	const originalFetch = (globalThis as Record<string, unknown>).fetch;
	(globalThis as Record<string, unknown>).fetch = async (url: unknown) => {
		uploadCalls.push(String(url));
		if (uploadBehavior instanceof Error) throw uploadBehavior;
		return {
			ok: uploadBehavior.status >= 200 && uploadBehavior.status < 300,
			status: uploadBehavior.status,
			json: async () => uploadBehavior
		};
	};
	afterAll(() => {
		(globalThis as Record<string, unknown>).fetch = originalFetch;
	});

	const {
		createGalleryWorkspace,
		formatGalleryTime,
		GALLERY_ALBUM_LIMIT
	} = await import('./galleryStore');

	function album(id: number, name = `Album ${id}`): AlbumRow {
		return { id, name, updatedAt: 1_700_000_000_000 + id };
	}
	function row(albumId: number, id: number, name = `pic-${id}.png`): ItemRow {
		return {
			id,
			albumId,
			attachmentUrl: `/uploads/${name}`,
			attachmentName: name,
			attachmentSize: 10,
			attachmentMime: 'image/png',
			uploadedBy: 7,
			uploadedAt: 1_700_000_000_000 + id,
			caption: null
		};
	}
	function file(name: string, type: string, content = 'bytes'): File {
		return new File([content], name, { type });
	}
	function resetDeps() {
		authToken = jwt('7', 'one');
		serverUrl = 'https://wabi.example';
		membershipDenied = false;
		albumsResult = [];
		addedItems = [];
		addImpl = null;
		uploadCalls.length = 0;
		uploadBehavior = {
			status: 200,
			body: { fileUrl: '/uploads/f.png', fileName: 'f.png', fileSize: 12 }
		};
		usersStore.set([]);
		membersStore.set([]);
	}

	/** A server that takes every file. The list fills with the names of what it was sent. */
	function takeFiles(): string[] {
		const sent: string[] = [];
		(globalThis as Record<string, unknown>).fetch = async (url: unknown, init?: RequestInit) => {
			const step = String(url).split('/').pop()!.split('?')[0];
			const asked = step === 'chunk' ? null : JSON.parse(String(init?.body));
			if (step === 'init') sent.push(asked.fileName);
			const body = step === 'init' ? { uploadId: asked.fileName, uploadToken: 't', uploadedBytes: 0 }
				: step === 'chunk' ? { uploadedBytes: (init?.body as Blob).size }
				: { fileUrl: `/uploads/${asked.uploadId}` };
			return { ok: true, status: 200, json: async () => body };
		};
		return sent;
	}
	const LOST = () => new TypeError('Failed to fetch');

	describe('gallery workspace lifecycle (GF02-GF05)', () => {
		test('mounted workspaces own separate state', async () => {
			resetDeps();
			const first = createGalleryWorkspace();
			const second = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1, 'a.png')] });
			await first.loadGallery('channel-a');
			expect(get(first.galleryItemsStore)).toHaveLength(1);
			expect(get(second.galleryItemsStore)).toHaveLength(0);
			expect(get(second.galleryChannelStore)).toBeNull();
			first.dispose();
			second.dispose();
		});

		test('a work names its uploader even when they are offline', async () => {
			resetDeps();
			// Uploader 7 is a member of the server but is not online.
			membersStore.set([{ dbUserId: 7, username: 'Somchai' }]);
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1)] });
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore)[0].creator?.username).toBe('Somchai');
			// Coming online brings the live profile, which wins.
			usersStore.set([{ dbUserId: 7, username: 'Somchai (site)' }]);
			workspace.refreshCreators();
			expect(get(workspace.galleryItemsStore)[0].creator?.username).toBe('Somchai (site)');
			workspace.dispose();
		});

		test('late loads for a previous channel never overwrite newer results', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let releaseFirst!: () => void;
			const firstGate = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => {
				if (get(workspace.galleryChannelStore) === 'channel-slow') await firstGate;
				return { album: album(albumId), items: [row(albumId, albumId)] };
			};
			const slow = workspace.loadGallery('channel-slow');
			await workspace.loadGallery('channel-fast');
			expect(get(workspace.galleryItemsStore).map((i) => i.attachmentName)).toEqual(['pic-1.png']);
			releaseFirst();
			await slow;
			// The stale slow-channel write must be fenced, not re-applied.
			expect(get(workspace.galleryChannelStore)).toBe('channel-fast');
			expect(get(workspace.galleryItemsStore).map((i) => i.attachmentName)).toEqual(['pic-1.png']);
			expect(get(workspace.galleryLoadingStore)).toBe(false);
			workspace.dispose();
		});

		test('partial album failure preserves successes with a warning and retry surface', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1), album(2)];
			itemsImpl = async (albumId) => {
				if (albumId === 2) throw new Error('album 2 exploded');
				return { album: album(albumId), items: [row(albumId, 1, 'kept.png')] };
			};
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore).map((i) => i.attachmentName)).toEqual(['kept.png']);
			expect(get(workspace.galleryErrorStore)).toBeNull();
			const warning = get(workspace.galleryWarningStore);
			expect(warning).not.toBeNull();
			expect(String(warning)).toMatch(/partial/i);
			workspace.dispose();
		});

		test('total album failure surfaces an error and clears items', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1), album(2)];
			itemsImpl = async () => {
				throw new Error('every album exploded');
			};
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore)).toEqual([]);
			expect(get(workspace.galleryWarningStore)).toBeNull();
			expect(get(workspace.galleryErrorStore)).not.toBeNull();
			workspace.dispose();
		});

		test('album listing at the fetch cap discloses the limit', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = Array.from({ length: GALLERY_ALBUM_LIMIT }, (_, n) => album(n + 1));
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [] });
			await workspace.loadGallery('channel-a');
			expect(String(get(workspace.galleryWarningStore) || '')).toMatch(/200/);
			workspace.dispose();
		});

		test('same-account token refresh does not lose recoverable results', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => {
				await gate;
				return { album: album(albumId), items: [row(albumId, 5, 'refreshed.png')] };
			};
			const pending = workspace.loadGallery('channel-a');
			authToken = jwt('7', 'two-after-refresh');
			release();
			await pending;
			expect(get(workspace.galleryItemsStore).map((i) => i.attachmentName)).toEqual(['refreshed.png']);
			expect(get(workspace.galleryErrorStore)).toBeNull();
			workspace.dispose();
		});

		test('times are said in the language of the app, and a date of another year says which', () => {
			const ago = (minutes: number) => Date.now() - minutes * 60_000 - 1000;
			expect(formatGalleryTime(ago(0), 'en')).toBe('now');
			// A clock that runs behind the server's must not say "in 2 minutes".
			expect(formatGalleryTime(Date.now() + 120_000, 'en')).toBe('now');
			expect(formatGalleryTime(ago(5), 'en')).toMatch(/^5 ?m.* ago$/);
			expect(formatGalleryTime(ago(5), 'es')).toMatch(/^hace 5/);
			expect(formatGalleryTime(ago(5), 'th')).toContain('5');
			expect(formatGalleryTime(ago(5), 'th')).not.toMatch(/ago/);
			expect(formatGalleryTime(ago(26 * 60), 'en')).toBe('yesterday');
			expect(formatGalleryTime(new Date(2019, 4, 3).getTime(), 'en')).toBe('May 3, 2019');
			const lately = new Date(Date.now() - 9 * 86_400_000);
			expect(/\d{4}/.test(formatGalleryTime(lately.getTime(), 'en'))).toBe(lately.getFullYear() !== new Date().getFullYear());
		});

		test('one work is covered for everybody, and the others stay as they are', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1), album(2)];
			// Items of two albums may have the same number.
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1, `a${albumId}.png`), { ...row(albumId, 2, `b${albumId}.png`), spoiler: albumId === 2 }] });
			await workspace.loadGallery('channel-a');
			const covered = () => get(workspace.galleryItemsStore).filter((item) => item.spoiler).map((item) => item.attachmentName).sort();
			expect(covered()).toEqual(['b2.png']);
			await workspace.setSpoiler(get(workspace.galleryItemsStore).find((item) => item.attachmentName === 'a1.png')!, true);
			expect(spoilerCalls).toEqual([[1, 1, true]]);
			expect(covered()).toEqual(['a1.png', 'b2.png']);
			// Somebody else uncovers one: the next look shows it.
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1, `a${albumId}.png`)] });
			await workspace.refresh('channel-a');
			expect(covered()).toEqual([]);
			workspace.dispose();
		});

		test('new words show at once, stay over an older read, and a refusal changes nothing', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			await workspace.loadGallery('channel-a');
			const work = () => get(workspace.galleryItemsStore)[0];
			let arrive = () => {};
			itemsImpl = (albumId) => new Promise((done) => { arrive = () => done({ album: album(albumId), items: [row(albumId, 1, 'a1.png')] }); });
			const looking = workspace.refresh('channel-a');
			await new Promise((done) => setTimeout(done));
			wordsImpl = async (albumId, id, words) => ({ id, albumId, attachmentName: words.name, caption: words.caption });
			expect(await workspace.setWords(work(), { name: 'The hill', caption: 'by night' })).toBe(true);
			arrive();
			expect(await looking).toBe(false);
			expect([work().attachmentName, work().caption]).toEqual(['The hill', 'by night']);
			wordsImpl = async () => { throw new Error('no'); };
			await expect(workspace.setWords(work(), { name: 'Other', caption: null })).rejects.toThrow('no');
			expect(work().attachmentName).toBe('The hill');
			workspace.dispose();
		});

		test('a whole list that was asked for before the new words does not take them away', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1, 'a1.png')] });
			await workspace.loadGallery('channel-a');
			let arrive = () => {};
			itemsImpl = (id) => new Promise((done) => { arrive = () => done({ album: album(id), items: [row(id, 1, 'a1.png')] }); });
			const older = workspace.loadGallery('channel-a');
			await new Promise((done) => setTimeout(done));
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1, 'The hill')] });
			wordsImpl = async (albumId, id, words) => ({ id, albumId, attachmentName: words.name, caption: words.caption });
			await workspace.setWords(get(workspace.galleryItemsStore)[0], { name: 'The hill', caption: null });
			arrive();
			await older;
			await new Promise((done) => setTimeout(done));
			expect(get(workspace.galleryItemsStore).map((item) => item.attachmentName)).toEqual(['The hill']);
			expect(get(workspace.galleryLoadingStore)).toBe(false);
			workspace.dispose();
		});

		test('removal confirms once, targets only one album entry and fences earlier reads', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1), album(2)];
			let removed = false;
			let hold = false;
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			itemsImpl = async (id) => {
				const items = removed && id === 1 ? [] : [row(id, 4, 'shared.png')];
				if (hold) await gate;
				return { album: album(id), items };
			};
			const calls: number[][] = [];
			deleteImpl = async (albumId, itemId) => { calls.push([albumId, itemId]); removed = true; };
			await workspace.loadGallery('channel-a');
			const item = get(workspace.galleryItemsStore).find((i) => i.albumId === 1)!;
			expect(await workspace.removeWork(item, async () => false)).toBe(false);
			expect(calls).toEqual([]);
			hold = true;
			const stale = workspace.refresh('channel-a');
			await new Promise((resolve) => setTimeout(resolve, 0));
			hold = false;
			const first = workspace.removeWork(item, async () => true);
			expect(await workspace.removeWork(item, async () => true)).toBe(false);
			expect(await first).toBe(true);
			release();
			// The list read before the removal still counts for everything else, without that work.
			expect(await stale).toBe(true);
			expect(calls).toEqual([[1, 4]]);
			expect(get(workspace.galleryItemsStore).map((i) => i.albumId)).toEqual([2]);
			workspace.dispose();
		});

		test('two removals run side by side, each shown as leaving, and the list is not read again for them', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let reads = 0;
			itemsImpl = async (id) => { reads += 1; return { album: album(id), items: [row(id, 1), row(id, 2), row(id, 3)] }; };
			await workspace.loadGallery('channel-a');
			const answers = new Map<number, () => void>();
			deleteImpl = (_album, item) => new Promise((resolve) => { answers.set(item, resolve); });
			const leaving = () => [...get(workspace.galleryLeavingStore)].sort();
			const [third, second] = get(workspace.galleryItemsStore);
			const removals = [workspace.removeWork(second, async () => true), workspace.removeWork(third, async () => true)];
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(leaving()).toEqual(['album-1-item-2', 'album-1-item-3']);
			// Still on the page until the server has said yes.
			expect(get(workspace.galleryItemsStore)).toHaveLength(3);
			answers.get(2)!();
			expect(await removals[0]).toBe(true);
			expect(leaving()).toEqual(['album-1-item-3']);
			answers.get(3)!();
			expect(await removals[1]).toBe(true);
			expect(leaving()).toEqual([]);
			expect(get(workspace.galleryItemsStore).map((i) => i.itemId)).toEqual([1]);
			expect(get(workspace.galleryCreatorsStore)[0].workCount).toBe(1);
			expect(reads).toBe(1);
			workspace.dispose();
		});

		test('a removal whose answer got lost counts as done when the work is gone, and as failed when nobody can tell', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let rows = [row(1, 1), row(1, 2)];
			itemsImpl = async (id) => ({ album: album(id), items: rows });
			await workspace.loadGallery('channel-a');
			const work = (id: number) => get(workspace.galleryItemsStore).find((i) => i.itemId === id)!;
			deleteImpl = async () => { rows = [row(1, 1)]; throw new Error('Failed to fetch'); };
			expect(await workspace.removeWork(work(2), async () => true)).toBe(true);
			expect(get(workspace.galleryItemsStore).map((i) => i.itemId)).toEqual([1]);
			// Now the list cannot be read either.
			deleteImpl = async () => { albumsResult = new Error('offline'); throw new Error('Failed to fetch'); };
			await expect(workspace.removeWork(work(1), async () => true)).rejects.toThrow('Failed to fetch');
			expect(get(workspace.galleryItemsStore).map((i) => i.itemId)).toEqual([1]);
			expect(get(workspace.galleryLeavingStore).size).toBe(0);
			workspace.dispose();
		});

		test('a list from before a removal whose answer got lost does not bring the work back', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let rows = [row(1, 1), row(1, 2)];
			let held: Promise<void> | null = null;
			itemsImpl = async (id) => { const items = rows; await held; return { album: album(id), items }; };
			await workspace.loadGallery('channel-a');
			let release!: () => void;
			held = new Promise((resolve) => { release = resolve; });
			const older = workspace.look('channel-a');
			await new Promise((resolve) => setTimeout(resolve, 0));
			held = null;
			deleteImpl = async () => { rows = [row(1, 1)]; throw LOST(); };
			const ids = () => get(workspace.galleryItemsStore).map((item) => item.itemId);
			expect(await workspace.removeWork(get(workspace.galleryItemsStore).find((item) => item.itemId === 2)!, async () => true)).toBe(true);
			expect(ids()).toEqual([1]);
			release();
			expect(await older).toBe('later');
			expect(ids()).toEqual([1]);
			workspace.dispose();
		});

		test('somebody else was quicker: a work the server no longer has is gone here too', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let reads = 0;
			itemsImpl = async (id) => { reads += 1; return { album: album(id), items: [row(id, 1)] }; };
			await workspace.loadGallery('channel-a');
			deleteImpl = async () => { throw Object.assign(new Error('Album item not found'), { status: 404 }); };
			expect(await workspace.removeWork(get(workspace.galleryItemsStore)[0]!, async () => true)).toBe(true);
			expect(get(workspace.galleryItemsStore)).toEqual([]);
			expect(reads).toBe(1);
			workspace.dispose();
		});

		test('a look that is overtaken by a change of server sends it nothing of this sign-in', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let asked = 0;
			itemsImpl = async (id) => { asked += 1; return { album: album(id), items: [row(id, 1)] }; };
			await workspace.loadGallery('channel-a');
			let answer!: (rows: AlbumRow[]) => void;
			albumsResult = () => new Promise((resolve) => { answer = resolve; });
			const look = workspace.look('channel-a');
			serverUrl = 'https://other.example';
			answer([album(1)]);
			expect(await look).toBe('later');
			expect(asked).toBe(1);
			workspace.dispose();
		});

		test('hundreds of works in one album count as all of them, unless the server sent fewer than it counts', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let sent = 600;
			itemsImpl = async (id) => ({ album: { ...album(id), itemCount: 600 }, items: Array.from({ length: sent }, (_, n) => row(id, n + 1)) });
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore)).toHaveLength(600);
			expect(get(workspace.galleryWarningStore)).toBeNull();
			expect(await workspace.look('channel-a')).toBe('all');
			sent = 500;
			expect(await workspace.look('channel-a')).toBe('some');
			expect(get(workspace.galleryWarningStore)).not.toBeNull();
			// Nobody said that the others are gone, so they stay.
			expect(get(workspace.galleryItemsStore)).toHaveLength(600);
			workspace.dispose();
		});

		test('a sign-out from another server leaves this gallery alone', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1)] });
			await workspace.loadGallery('channel-a');
			for (const fn of [...sessionClearListeners]) fn('https://another.example');
			expect(get(workspace.galleryItemsStore)).toHaveLength(1);
			for (const fn of [...sessionClearListeners]) fn(serverUrl);
			expect(get(workspace.galleryItemsStore)).toHaveLength(0);
			workspace.dispose();
		});

		test('a look says whether the whole gallery was read, a part of it, or whether it is still due', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1), album(2)];
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1)] });
			await workspace.loadGallery('channel-a');
			expect(await workspace.look('channel-a')).toBe('all');
			itemsImpl = async (id) => { if (id === 2) throw new Error('album 2'); return { album: album(id), items: [] }; };
			expect(await workspace.look('channel-a')).toBe('some');
			// What the first album lacks now is gone. Nobody could say about the second.
			expect(get(workspace.galleryItemsStore).map((item) => item.albumId)).toEqual([2]);
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1)] });
			const loading = workspace.loadGallery('channel-a');
			expect(await workspace.look('channel-a')).toBe('later');
			await loading;
			workspace.dispose();
		});

		test('server rejection preserves the work and a room switch cancels confirmation', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (id) => ({ album: album(id), items: [row(id, 1)] });
			await workspace.loadGallery('channel-a');
			let calls = 0;
			deleteImpl = async () => { calls++; throw new Error('Forbidden'); };
			const item = get(workspace.galleryItemsStore)[0]!;
			await expect(workspace.removeWork(item, async () => true)).rejects.toThrow('Forbidden');
			expect(get(workspace.galleryItemsStore)).toHaveLength(1);
			expect(await workspace.removeWork(item, async () => {
				await workspace.loadGallery('channel-b');
				return true;
			})).toBe(false);
			expect(calls).toBe(1);
			workspace.dispose();
		});

		test('a quiet look brings a new picture without a loading state, and keeps everything when it cannot', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let rows = [row(1, 1)];
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: rows });
			await workspace.loadGallery('channel-a');
			const loading: boolean[] = [];
			workspace.galleryLoadingStore.subscribe((now) => loading.push(now));
			const names = () => get(workspace.galleryItemsStore).map((i) => i.attachmentName);

			const before = get(workspace.galleryItemsStore);
			expect(await workspace.refresh('channel-a')).toBe(true);
			expect(get(workspace.galleryItemsStore)).toBe(before);

			rows = [row(1, 1), row(1, 2)];
			expect(await workspace.refresh('channel-a')).toBe(true);
			expect(names()).toEqual(['pic-2.png', 'pic-1.png']);

			// One album that cannot be read must not take its pictures off the page.
			albumsResult = [album(1), album(2)];
			itemsImpl = async (albumId) => {
				if (albumId === 1) throw new Error('album 1 exploded');
				return { album: album(albumId), items: [row(2, 9)] };
			};
			await workspace.refresh('channel-a');
			albumsResult = new Error('offline');
			await workspace.refresh('channel-a');
			expect(names()).toEqual(['pic-9.png', 'pic-2.png', 'pic-1.png']);
			expect(get(workspace.galleryErrorStore)).toBeNull();
			expect(get(workspace.galleryWarningStore)).toBeNull();
			expect(loading).toEqual([false]);
			workspace.dispose();
		});

		test('leaving ends a request of the upload that hangs', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (id) => ({ album: album(id), items: [] });
			await workspace.loadGallery('channel-a');
			const before = (globalThis as Record<string, unknown>).fetch;
			(globalThis as Record<string, unknown>).fetch = (_url: unknown, init?: RequestInit) =>
				new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
			const upload = workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png'), file('b.png', 'image/png')]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			workspace.dispose();
			const result = await upload;
			expect([result.uploaded, result.failed.map((one) => one.name)]).toEqual([0, ['a.png', 'b.png']]);
			(globalThis as Record<string, unknown>).fetch = before;
		});

		test('a quiet look for a gallery that was left is dropped', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1)] });
			await workspace.loadGallery('channel-a');
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			itemsImpl = async (albumId) => { await gate; return { album: album(albumId), items: [row(albumId, 8, 'left.png')] }; };
			const look = workspace.refresh('channel-a');
			await Promise.resolve();
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 2, 'here.png')] });
			await workspace.loadGallery('channel-b');
			release();
			expect(await look).toBe(false);
			expect(get(workspace.galleryItemsStore).map((i) => i.attachmentName)).toEqual(['here.png']);
			workspace.dispose();
		});

		test('logout/session clear retires gallery state and fences late writes', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => {
				await gate;
				return { album: album(albumId), items: [row(albumId, 5, 'late.png')] };
			};
			const pending = workspace.loadGallery('channel-a');
			authToken = null;
			for (const fn of [...sessionClearListeners]) fn(serverUrl);
			release();
			await pending;
			expect(get(workspace.galleryItemsStore)).toEqual([]);
			expect(get(workspace.galleryChannelStore)).toBeNull();
			workspace.dispose();
		});

		test('upload keeps acknowledged counts with per-file errors and MIME fallback', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			const inits: Array<Record<string, unknown>> = [];
			(globalThis as Record<string, unknown>).fetch = async (url: unknown, init?: RequestInit) => {
				uploadCalls.push(String(url));
				const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
				if (String(url).endsWith('/init')) {
					const body = JSON.parse(String(init?.body));
					inits.push(body);
					if (body.fileName === 'bad-clip.mp4') return { ok: false, status: 415, json: async () => ({}) };
					return ok({ uploadId: `u${inits.length}`, uploadToken: 't', uploadedBytes: 0 });
				}
				if (String(url).includes('/chunk')) return ok({ uploadedBytes: (init?.body as Blob).size });
				return ok({ fileUrl: `/uploads/ok-${inits.length}.png` });
			};
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [] });
			const result = await workspace.uploadGalleryImages('channel-a', [
				file('typed.png', 'image/png'),
				file('untyped-photo.jpg', ''),
				file('clip.mp4', ''),
				file('bad-clip.mp4', '')
			]);
			// All four are gallery-eligible through MIME fallback; the failed
			// last upload must not erase the three acknowledged uploads.
			expect(result.uploaded).toBe(3);
			expect(result.perFileErrors).toHaveLength(1);
			expect(result.perFileErrors[0].fileName).toBe('bad-clip.mp4');
			expect(result.failed.map((each) => each.name)).toEqual(['bad-clip.mp4']);
			expect(result.skipped).toEqual([]);
			expect(result.errors).toHaveLength(1);
			const mimes = addedItems.map((entry) => entry.payload['attachmentMime']);
			expect(mimes).toContain('image/png');
			expect(mimes).toContain('image/jpeg');
			expect(mimes).toContain('video/mp4');
			// Pictures go in as attachments of this room, whose rules then apply. The bare
			// /api/upload route is for server branding and turns members away.
			expect(inits.every((init) => init['channelId'] === 'channel-a' && init['forAlbum'] === true)).toBe(true);
			expect(uploadCalls.some((url) => url.endsWith('/api/upload'))).toBe(false);
			workspace.dispose();
		});

		test('files a gallery cannot show are named, and the others still go in', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [] });
			(globalThis as Record<string, unknown>).fetch = async (url: unknown, init?: RequestInit) => ({
				ok: true, status: 200,
				json: async () => String(url).endsWith('/init') ? { uploadId: 'u', uploadToken: 't', uploadedBytes: 0 }
					: String(url).includes('/chunk') ? { uploadedBytes: (init?.body as Blob).size } : { fileUrl: '/uploads/ok.png' }
			});
			const mixed = await workspace.uploadGalleryImages('channel-a', [file('sources.zip', 'application/zip'), file('lake.png', 'image/png'), file('song.mp3', 'audio/mpeg')]);
			expect(mixed).toMatchObject({ uploaded: 1, skipped: ['sources.zip', 'song.mp3'], failed: [] });
			const none = await workspace.uploadGalleryImages('channel-a', [file('sources.zip', 'application/zip')]);
			expect(none).toMatchObject({ uploaded: 0, skipped: ['sources.zip'], failed: [] });
			// The list cannot be read: nothing went in, and every picture is there for another try.
			albumsResult = new Error('offline');
			const cut = await workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png'), file('b.png', 'image/png')]);
			expect(cut.uploaded).toBe(0);
			expect(cut.failed.map((each) => each.name)).toEqual(['a.png', 'b.png']);
			workspace.dispose();
		});

		test('a refusal is told apart from files that did not get through', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [] });
			(globalThis as Record<string, unknown>).fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: 'Guests cannot upload files' }) });
			const refused = await workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png')]);
			expect(refused).toMatchObject({ uploaded: 0, refused: true, errors: ['a.png: Guests cannot upload files'] });
			(globalThis as Record<string, unknown>).fetch = async () => { throw new TypeError('Failed to fetch'); };
			// An upload outlasts a short tunnel before it gives up. Its breaks go by a hundred times faster here.
			const clock = globalThis.setTimeout;
			(globalThis as Record<string, unknown>).setTimeout = (call: () => void, ms = 0) => clock(call, ms / 100);
			const cut = await workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png')])
				.finally(() => { globalThis.setTimeout = clock; });
			expect(cut.uploaded).toBe(0);
			expect(cut.failed).toHaveLength(1);
			expect(cut.refused).toBeUndefined();
			workspace.dispose();
		});

		test('a no to one file ends the upload: the others would hear the same', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			const asked: string[] = [];
			(globalThis as Record<string, unknown>).fetch = async (url: unknown) => { asked.push(String(url)); return { ok: false, status: 403, json: async () => ({ error: 'You cannot add files here' }) }; };
			const result = await workspace.uploadGalleryImages('channel-a', ['a.png', 'b.png', 'c.png'].map((name) => file(name, 'image/png')));
			expect(result).toMatchObject({ uploaded: 0, refused: true });
			expect(result.failed.map((each) => each.name)).toEqual(['a.png', 'b.png', 'c.png']);
			expect(asked).toHaveLength(1);
			workspace.dispose();
		});

		test('works that get in while the list is still coming are there with it, and it is asked for once more', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let asked = 0, release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			albumsResult = [album(1)];
			const all = () => [row(1, 1, 'old.png'), row(1, 2, 'one.png'), row(1, 3, 'two.png')];
			itemsImpl = async (id) => { asked += 1; if (asked > 1) return { album: album(id), items: all() }; await gate; return { album: album(id), items: all().slice(0, 1) }; };
			const loading = workspace.loadGallery('channel-a');
			for (const [id, name] of [[2, 'one.png'], [3, 'two.png']] as const) workspace.added('channel-a', album(1) as any, row(1, id, name) as any);
			workspace.added('channel-b', album(1) as any, row(1, 4, 'elsewhere.png') as any);
			release();
			await loading;
			expect(get(workspace.galleryItemsStore).map((item) => item.attachmentName).sort()).toEqual(['old.png', 'one.png', 'two.png']);
			expect(get(workspace.galleryLoadingStore)).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(asked).toBe(2);
			expect(get(workspace.galleryItemsStore)).toHaveLength(3);
			workspace.dispose();
		});

		test('a list that comes late knows better than the work from before: its cover stays', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			let asked = 0, release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			albumsResult = [album(1)];
			itemsImpl = async (id) => { asked += 1; await gate; return { album: album(id), items: [{ ...row(id, 2, 'one.png'), spoiler: true, caption: 'The end' }] }; };
			const loading = workspace.loadGallery('channel-a');
			workspace.added('channel-a', album(1) as any, row(1, 2, 'one.png') as any);
			release();
			await loading;
			expect(get(workspace.galleryItemsStore).map((item) => [item.spoiler, item.caption])).toEqual([[true, 'The end']]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(asked).toBe(1);
			workspace.dispose();
		});

		test('Stop does not wait for a list that hangs', async () => {
			resetDeps();
			takeFiles();
			const workspace = createGalleryWorkspace();
			albumsResult = () => new Promise(() => {});
			const upload = workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png')]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			workspace.stopUploads();
			const result = await upload;
			expect([result.uploaded, result.failed.map((one) => one.name)]).toEqual([0, ['a.png']]);
			albumsResult = [album(1)];
			expect(await workspace.uploadGalleryImages('channel-a', result.failed)).toMatchObject({ uploaded: 1, failed: [] });
			workspace.dispose();
		});

		test('Stop ends a request that hangs, and another try goes through', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (id) => ({ album: album(id), items: [] });
			(globalThis as Record<string, unknown>).fetch = (_url: unknown, init?: RequestInit) =>
				new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
			const upload = workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png'), file('b.png', 'image/png')]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			workspace.stopUploads();
			const result = await upload;
			expect([result.uploaded, result.failed.map((one) => one.name), result.refused]).toEqual([0, ['a.png', 'b.png'], undefined]);
			takeFiles();
			expect(await workspace.uploadGalleryImages('channel-a', result.failed)).toMatchObject({ uploaded: 2, failed: [] });
			workspace.dispose();
		});

		test('a new entry whose answer got lost is looked up and counts, once', async () => {
			resetDeps();
			takeFiles();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let rows: ItemRow[] = [];
			itemsImpl = async (id) => ({ album: album(id), items: rows });
			let wanted: { isCurrent?: () => boolean } | undefined;
			addImpl = async (id, payload, options) => {
				wanted = options;
				rows = [...rows, row(id, rows.length + 1, String(payload.attachmentName))];
				throw LOST();
			};
			await workspace.loadGallery('channel-a');
			const result = await workspace.uploadGalleryImages('channel-a', [file('lake.png', 'image/png')]);
			expect(result).toMatchObject({ uploaded: 1, failed: [], errors: [] });
			expect(get(workspace.galleryItemsStore).map((item) => item.attachmentName)).toEqual(['lake.png']);
			// While the server asks for time, leaving the gallery ends it.
			expect(wanted!.isCurrent!()).toBe(true);
			workspace.dispose();
			expect(wanted!.isCurrent!()).toBe(false);
		});

		test('another try sends no file twice and adds no work twice', async () => {
			resetDeps();
			const sent = takeFiles();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let rows: ItemRow[] = [];
			let online = true, adds = 0;
			itemsImpl = async (id) => { if (!online) throw LOST(); return { album: album(id), items: rows }; };
			// The entry is made, and then the line is gone: nobody can say.
			addImpl = async (id, payload) => { adds += 1; rows = [...rows, row(id, rows.length + 1, String(payload.attachmentName))]; online = false; throw LOST(); };
			const first = await workspace.uploadGalleryImages('channel-a', [file('lake.png', 'image/png')]);
			expect(first.failed.map((each) => each.name)).toEqual(['lake.png']);
			online = true;
			expect(await workspace.uploadGalleryImages('channel-a', first.failed)).toMatchObject({ uploaded: 1, failed: [] });
			expect([sent, adds, rows.length]).toEqual([['lake.png'], 1, 1]);
			// Here no entry was made: the next try makes it, with the file that is there already.
			addImpl = async () => { throw Object.assign(new Error('Service unavailable'), { status: 503 }); };
			const second = await workspace.uploadGalleryImages('channel-a', [file('hill.png', 'image/png')]);
			expect(second.failed.map((each) => each.name)).toEqual(['hill.png']);
			addImpl = null;
			expect(await workspace.uploadGalleryImages('channel-a', second.failed)).toMatchObject({ uploaded: 1, failed: [] });
			expect(sent).toEqual(['lake.png', 'hill.png']);
			expect(addedItems.map((entry) => entry.payload['attachmentUrl'])).toEqual(['/uploads/hill.png']);
			workspace.dispose();
		});

		test('Stop does not wait for a look at what an earlier try did', async () => {
			resetDeps();
			takeFiles();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let rows: ItemRow[] = [], online = false, adds = 0;
			itemsImpl = async (id) => { if (!online) throw LOST(); return { album: album(id), items: rows }; };
			addImpl = async (id, payload) => { adds += 1; rows = [...rows, row(id, 1, String(payload.attachmentName))]; throw LOST(); };
			const first = await workspace.uploadGalleryImages('channel-a', [file('lake.png', 'image/png')]);
			const answers = itemsImpl;
			itemsImpl = () => new Promise(() => {});
			const second = workspace.uploadGalleryImages('channel-a', first.failed);
			await new Promise((resolve) => setTimeout(resolve, 5));
			workspace.stopUploads();
			expect((await second).failed.map((each) => each.name)).toEqual(['lake.png']);
			itemsImpl = answers; online = true;
			expect(await workspace.uploadGalleryImages('channel-a', first.failed)).toMatchObject({ uploaded: 1, failed: [] });
			expect(adds).toBe(1);
			workspace.dispose();
		});

		test('upload never continues against a changed server', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			(globalThis as Record<string, unknown>).fetch = async (url: unknown) => {
				uploadCalls.push(String(url));
				await gate;
				return {
					ok: true,
					status: 200,
					json: async () => ({ fileUrl: '/uploads/x.png', fileName: 'x.png', fileSize: 4 })
				};
			};
			const pending = workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png')]);
			serverUrl = 'https://other.example';
			release();
			const result = await pending;
			expect(result.uploaded).toBe(0);
			expect(addedItems).toEqual([]);
			expect(uploadCalls.every((url) => url.startsWith('https://wabi.example'))).toBe(true);
			workspace.dispose();
		});

		test('revoked group membership fails fast with an error', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			membershipDenied = true;
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore)).toEqual([]);
			expect(get(workspace.galleryErrorStore)).toMatch(/unavailable|access|membership/i);
			workspace.dispose();
		});

		test('disposed workspaces stop loading and uploading', async () => {
			resetDeps();
			const workspace = createGalleryWorkspace();
			albumsResult = [album(1)];
			itemsImpl = async (albumId) => ({ album: album(albumId), items: [row(albumId, 1)] });
			workspace.dispose();
			await workspace.loadGallery('channel-a');
			expect(get(workspace.galleryItemsStore)).toEqual([]);
			const result = await workspace.uploadGalleryImages('channel-a', [file('a.png', 'image/png')]);
			expect(result.uploaded).toBe(0);
			expect(addedItems).toEqual([]);
		});
	});
}
