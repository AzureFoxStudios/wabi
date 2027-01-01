import { writable, get } from 'svelte/store';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { getServerUrl, normalizeServerUrl } from '$lib/serverUrl';
import { albumUploads, answered, statusOf } from '$lib/components/media-albums/albumUploads';
import { serverMembers, users, type User } from '$lib/socket';
import { groupMembership } from './groupAccess';
import type { MembershipLease } from './groupMembership';
import { guessGalleryMediaKind } from './galleryFilter';
import {
	listMediaAlbums,
	listMediaAlbumItems,
	createMediaAlbum,
	setMediaAlbumItemSpoiler,
	setMediaAlbumItemWords,
	deleteMediaAlbumItem,
	type MediaAlbum,
	type MediaAlbumItem
} from '$lib/api';

export interface GalleryItem {
	id: string;
	albumId: number;
	albumName: string;
	attachmentUrl: string;
	attachmentName: string;
	attachmentSize: number | null;
	attachmentMime: string | null;
	caption: string | null;
	uploadedBy: number;
	uploadedAt: number;
	creator: User | null;
	/** Shown covered until somebody opens it. */
	spoiler: boolean;
	/** Where the server keeps it, and who may cover it besides whoever uploaded it. */
	itemId: number;
	addedBy: number | null;
	albumOwner: number;
}

export interface GalleryCreator {
	dbUserId: number;
	username: string;
	profilePicture?: string;
	color?: string;
	bannerUrl?: string;
	workCount: number;
	latestUpload: number;
}

export interface GalleryUploadFileError {
	fileName: string;
	message: string;
}

export interface GalleryUploadResult {
	uploaded: number;
	errors: string[];
	perFileErrors: GalleryUploadFileError[];
	/** Names of files that were left out, because a gallery cannot show them. */
	skipped: string[];
	/** Files that belong in the gallery and are not in it, for another try. */
	failed: File[];
	/** The server said no to this person here. It is never about one file, so another try would end the same way. */
	refused?: boolean;
}

/**
 * What came of reading the list again. `all`: every album was read to its end, so a work that is not
 * on the list is gone. `some`: a part did not come. `later`: it was set aside and is still due.
 */
export type GalleryLook = 'all' | 'some' | 'later';

export const GALLERY_ALBUM_LIMIT = 200;
export const GALLERY_ALBUM_ITEM_LIMIT = 500;
export const GALLERY_RECENT_COUNT = 6;

const EXTENSION_MIME: Record<string, string> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	bmp: 'image/bmp',
	svg: 'image/svg+xml',
	tif: 'image/tiff',
	tiff: 'image/tiff',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'image/quicktime'.replace('image/', 'video/'),
	m4v: 'video/x-m4v',
	mkv: 'video/x-matroska',
	avi: 'video/x-msvideo',
	ogv: 'video/ogg'
};

function extensionOf(name: string): string | null {
	const trimmed = (name || '').trim().toLowerCase();
	const dot = trimmed.lastIndexOf('.');
	if (dot < 0 || dot === trimmed.length - 1) return null;
	const ext = trimmed.slice(dot + 1);
	return /^[a-z0-9]{2,5}$/.test(ext) ? ext : null;
}

/** Browser File.type is empty for several camera/converted files — fall back to extension. */
export function resolveGalleryMime(file: File): string | null {
	const declared = (file.type || '').trim().toLowerCase();
	if (declared) return declared;
	const ext = extensionOf(file.name);
	if (ext && EXTENSION_MIME[ext]) return EXTENSION_MIME[ext];
	return null;
}

export function isGalleryFile(file: File): boolean {
	return guessGalleryMediaKind(resolveGalleryMime(file), file.name) !== 'unknown';
}

function tokenSubject(token: string | null): string | null {
	if (!token) return null;
	try {
		const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
		return typeof payload.sub === 'string' ? payload.sub : null;
	} catch {
		return null;
	}
}

// Mirrors channelMembership.current(): cancel stale client work on server or
// account changes, but permit a same-account access-token refresh mid-flight
// so legitimate refreshes never lose recoverable gallery work.
function sessionCurrent(serverBefore: string, tokenBefore: string | null): boolean {
	const next = getAuthToken();
	if (getServerUrl() !== serverBefore || !next) return false;
	if (next === tokenBefore) return true;
	const before = tokenSubject(tokenBefore);
	return !!before && before === tokenSubject(next);
}

type MembershipHelper = {
	realm?: () => string | null;
	onContextChanged?: (fn: (previous: string[]) => void) => () => void;
	onRevoked?: (fn: (event: { channelId: string }) => void) => () => void;
	tracks?: (id: string) => boolean;
	capture?: (id: string) => MembershipLease;
	current?: (lease: MembershipLease) => boolean;
};

// The group singleton is the configured helper; method guards tolerate
// narrowed test doubles (bun's mock.module cache is process-wide, so other
// suites register a slim groupAccess mock). Album/membership enforcement
// itself stays server-side via fetchChannel; this lease only cancels stale
// client work the same way captureGroupAccess does.
const membership = groupMembership as unknown as MembershipHelper;

function channelLease(channelId: string): () => boolean {
	if (
		typeof membership.tracks !== 'function' ||
		typeof membership.capture !== 'function' ||
		typeof membership.current !== 'function'
	) {
		return () => true;
	}
	if (!membership.tracks(channelId)) return () => true;
	const lease = membership.capture(channelId);
	return () => {
		try {
			return membership.current!(lease);
		} catch {
			return false;
		}
	};
}

// Each mounted Gallery owns its items, filters source state and request lifetime.
export function createGalleryWorkspace() {
	const galleryItems = writable<GalleryItem[]>([]);
	const galleryCreators = writable<GalleryCreator[]>([]);
	const galleryLoading = writable(false);
	const galleryError = writable<string | null>(null);
	const galleryWarning = writable<string | null>(null);
	const galleryChannelId = writable<string | null>(null);
	/** Works on their way out: the server has been told, its answer is not here yet. */
	const galleryLeaving = writable<ReadonlySet<string>>(new Set());

	const galleryItemsStore = galleryItems;
	const galleryCreatorsStore = galleryCreators;
	const galleryLoadingStore = galleryLoading;
	const galleryErrorStore = galleryError;
	const galleryWarningStore = galleryWarning;
	const galleryChannelStore = galleryChannelId;

	let generation = 0;
	let disposed = false;
	let loadRequestId = 0;
	/** Taken out here. A list that was read before that and arrives after it must not bring them back. */
	const takenOut = new Set<string>();
	/** Counts the looks. What one up to `outdated` brings is older than what the page shows. */
	let looks = 0;
	let outdated = 0;
	const uploads = albumUploads();
	/** Counts the stops: an upload that began before the last one ends. */
	let stops = 0;
	/** Works that got in while the list was on its way: it can have been read before them. */
	let arrivals: Array<{ album: MediaAlbum; entry: MediaAlbumItem }> = [];

	function clear() {
		generation += 1;
		loadRequestId += 1;
		takenOut.clear();
		arrivals = [];
		uploads.forget();
		galleryLeaving.set(new Set());
		galleryItems.set([]);
		galleryCreators.set([]);
		galleryChannelId.set(null);
		galleryLoading.set(false);
		galleryError.set(null);
		galleryWarning.set(null);
	}

	function snapshotSession(): { server: string; token: string | null } {
		return { server: getServerUrl(), token: getAuthToken() };
	}

	// Fence on server/account/session ownership, not on the raw token string,
	// so a legitimate same-account token refresh keeps recoverable work while
	// logout, account/server switches and disposal retire it.
	function capture(channelId: string) {
		const version = generation;
		const before = snapshotSession();
		return () =>
			!disposed &&
			generation === version &&
			get(galleryChannelId) === channelId &&
			sessionCurrent(before.server, before.token);
	}

	// Another tab can sign out of another server. That is not this gallery's sign-in.
	const stopAuth = onAuthSessionCleared((server) => {
		if (server === normalizeServerUrl(getServerUrl())) clear();
	});
	const stopContext =
		typeof membership.onContextChanged === 'function' ? membership.onContextChanged(clear) : () => {};
	const stopRevocation =
		typeof membership.onRevoked === 'function'
			? membership.onRevoked((event) => {
					if (event.channelId === get(galleryChannelId)) clear();
				})
			: () => {};
	function dispose() {
		disposed = true;
		clear();
		stopAuth();
		stopContext();
		stopRevocation();
	}

	function resolveAssetUrl(attachmentUrl: string): string {
		if (!attachmentUrl) return '';
		if (attachmentUrl.startsWith('data:')) return attachmentUrl;
		if (attachmentUrl.startsWith('http://') || attachmentUrl.startsWith('https://')) {
			try {
				const url = new URL(attachmentUrl);
				const isLocal =
					(url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
					url.pathname.startsWith('/uploads/');
				if (isLocal) {
					return `${getServerUrl()}${url.pathname}${url.search}${url.hash}`;
				}
			} catch {
				// fall through
			}
			return attachmentUrl;
		}
		const normalized = attachmentUrl.startsWith('/') ? attachmentUrl : `/${attachmentUrl}`;
		return `${getServerUrl()}${normalized}`;
	}

	function applyCreatorLabels(allItems: GalleryItem[], allUsers: User[]): GalleryCreator[] {
		const creatorMap = new Map<number, { count: number; latest: number }>();
		for (const item of allItems) {
			item.creator = allUsers.find((u) => u.dbUserId === item.uploadedBy) || null;
			const existing = creatorMap.get(item.uploadedBy);
			if (existing) {
				existing.count++;
				if (item.uploadedAt > existing.latest) existing.latest = item.uploadedAt;
			} else {
				creatorMap.set(item.uploadedBy, { count: 1, latest: item.uploadedAt });
			}
		}
		const creators: GalleryCreator[] = [];
		for (const [dbUserId, stats] of creatorMap) {
			const user = allUsers.find((u) => u.dbUserId === dbUserId);
			creators.push({
				dbUserId,
				username: user?.username || `User #${dbUserId}`,
				profilePicture: user?.profilePicture,
				color: user?.color || user?.roleColor,
				workCount: stats.count,
				latestUpload: stats.latest
			});
		}
		creators.sort((a, b) => b.latestUpload - a.latestUpload);
		return creators;
	}

	/**
	 * Everyone a work could belong to: all members of the server, with whoever is online laid
	 * over the top. The online list alone would leave works by anyone offline with no name.
	 */
	function knownPeople(): User[] {
		const people = new Map<number, User>();
		for (const user of [...get(serverMembers), ...get(users)]) {
			if (typeof user?.dbUserId === 'number') people.set(user.dbUserId, user);
		}
		return [...people.values()];
	}

	/** Re-resolve creator labels from the live user list without refetching. */
	function refreshCreators(): void {
		if (disposed) return;
		const allUsers = knownPeople();
		galleryItems.update((items) => {
			const creators = applyCreatorLabels(items, allUsers);
			galleryCreators.set(creators);
			return items;
		});
	}

	function toGalleryItem(album: MediaAlbum, raw: MediaAlbumItem): GalleryItem | null {
		if (guessGalleryMediaKind(raw.attachmentMime, raw.attachmentName) === 'unknown') return null;
		return {
			id: `album-${raw.albumId}-item-${raw.id}`,
			albumId: raw.albumId,
			albumName: album.name,
			attachmentUrl: resolveAssetUrl(raw.attachmentUrl),
			attachmentName: raw.attachmentName,
			attachmentSize: raw.attachmentSize,
			attachmentMime: raw.attachmentMime,
			caption: raw.caption,
			uploadedBy: raw.uploadedBy,
			uploadedAt: raw.uploadedAt,
			creator: null,
			spoiler: raw.spoiler,
			itemId: raw.id,
			addedBy: raw.addedBy,
			albumOwner: album.createdBy
		};
	}

	/**
	 * Every album's works in one list, newest first. What the page shows of an album that could
	 * not be read, or came cut short, stays in it, so a work that is missing afterwards is really gone.
	 */
	function collectItems(albums: MediaAlbum[], results: PromiseSettledResult<{ album: MediaAlbum; items: MediaAlbumItem[] }>[]) {
		const allItems: GalleryItem[] = [];
		const shown = get(galleryItems);
		const keep = (from: (item: GalleryItem) => boolean) => allItems.push(...shown.filter((item) => from(item) && !takenOut.has(item.id)));
		let failures = 0;
		let cutShort = false;
		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			const album = albums[i];
			if (!album) continue;
			if (result.status !== 'fulfilled') {
				failures++;
				keep((item) => item.albumId === album.id);
				continue;
			}
			for (const raw of result.value.items) {
				const item = toGalleryItem(album, raw);
				if (item && !takenOut.has(item.id)) allItems.push(item);
			}
			const { items } = result.value;
			if (items.length < result.value.album.itemCount) {
				cutShort = true;
				keep((item) => item.albumId === album.id && !items.some((raw) => raw.id === item.itemId));
			}
		}
		if (albums.length >= GALLERY_ALBUM_LIMIT) keep((item) => !albums.some((album) => album.id === item.albumId));
		allItems.sort((a, b) => b.uploadedAt - a.uploadedAt);
		return { allItems, failures, cutShort };
	}

	/** What is missing, for the console: the page says it in the person's own language. */
	function warningText(albumCount: number, failures: number, cutShort: boolean): string | null {
		const warnings: string[] = [];
		if (failures > 0) {
			warnings.push(
				`Showing partial results: ${failures} of ${albumCount} album${albumCount === 1 ? '' : 's'} failed to load.`
			);
		}
		if (albumCount >= GALLERY_ALBUM_LIMIT) warnings.push(`Showing the first ${GALLERY_ALBUM_LIMIT} albums.`);
		if (cutShort) warnings.push('Some albums came without all of their items.');
		return warnings.length > 0 ? warnings.join(' ') : null;
	}

	/**
	 * What others added or took out since, for a gallery that stays open. It says nothing while it
	 * runs, and of an album that did not load the page keeps what it shows.
	 */
	async function look(channelId: string): Promise<GalleryLook> {
		const current = capture(channelId);
		const token = getAuthToken();
		if (!token || !current()) return 'some';
		if (get(galleryLoading)) return 'later';
		const requestId = loadRequestId;
		const mine = ++looks;
		try {
			const hasAccess = channelLease(channelId);
			const counts = () => requestId === loadRequestId && mine > outdated && current() && hasAccess();
			const albums = await listMediaAlbums(token, 'channel', channelId, GALLERY_ALBUM_LIMIT);
			if (!counts()) return 'later'; // this sign-in must not be sent to a server chosen meanwhile
			const results = await Promise.allSettled(
				albums.map((album) => listMediaAlbumItems(token, album.id, GALLERY_ALBUM_ITEM_LIMIT))
			);
			if (!counts()) return 'later';
			const { allItems, failures, cutShort } = collectItems(albums, results);
			outdated = mine;
			const warning = warningText(albums.length, failures, cutShort);
			if (failures === 0) {
				galleryError.set(null);
				galleryWarning.set(warning);
			}
			const works = (items: GalleryItem[]) => JSON.stringify(items.map((item) => ({ ...item, creator: null })));
			if (works(allItems) !== works(get(galleryItems))) {
				const creators = applyCreatorLabels(allItems, knownPeople());
				galleryItems.set(allItems);
				galleryCreators.set(creators);
			}
			return warning === null ? 'all' : 'some';
		} catch {
			return 'some'; // The next look tries again. What is on the page stays.
		}
	}

	/** A look for the room watcher: false when it was set aside and another one is still due. */
	const refresh = async (channelId: string): Promise<boolean> => (await look(channelId)) !== 'later';

	/** `quiet`: looking again while the pictures are shown. */
	async function loadGallery(channelId: string, quiet = false): Promise<void> {
		if (disposed || (quiet && get(galleryChannelId) !== channelId)) return;
		if (typeof membership.realm === 'function') membership.realm();
		if (get(galleryChannelId) !== channelId) clear();
		const requestId = ++loadRequestId;
		const token = getAuthToken();
		if (!token || !channelId) {
			galleryItems.set([]);
			galleryCreators.set([]);
			galleryChannelId.set(null);
			return;
		}

		let hasAccess: () => boolean = () => true;
		try {
			hasAccess = channelLease(channelId);
		} catch (err) {
			galleryError.set(err instanceof Error ? err.message : 'Group access changed');
			galleryItems.set([]);
			galleryCreators.set([]);
			return;
		}

		galleryChannelId.set(channelId);
		const isCurrent = capture(channelId);
		if (!quiet) {
			galleryLoading.set(true);
			galleryError.set(null);
			galleryWarning.set(null);
		}

		try {
			const albums = await listMediaAlbums(token, 'channel', channelId, GALLERY_ALBUM_LIMIT);
			if (requestId !== loadRequestId || !isCurrent()) return;
			if (!hasAccess()) return;

			if (albums.length === 0) {
				galleryItems.set([]);
				galleryCreators.set([]);
				galleryLoading.set(false);
				return;
			}

			const itemResults = await Promise.allSettled(
				albums.map((album) => listMediaAlbumItems(token, album.id, GALLERY_ALBUM_ITEM_LIMIT))
			);
			if (requestId !== loadRequestId || !isCurrent()) return;
			if (!hasAccess()) return;

			const { allItems, failures, cutShort } = collectItems(albums, itemResults);

			if (allItems.length === 0 && failures > 0) {
				galleryError.set(
					`Failed to load gallery: ${failures} of ${albums.length} album${albums.length === 1 ? '' : 's'} could not be loaded.`
				);
				galleryItems.set([]);
				galleryCreators.set([]);
				return;
			}

			const creators = applyCreatorLabels(allItems, knownPeople());
			if (requestId !== loadRequestId || !isCurrent()) return;
			galleryItems.set(allItems);
			galleryCreators.set(creators);

			galleryWarning.set(warningText(albums.length, failures, cutShort));
		} catch (err) {
			if (requestId !== loadRequestId || !isCurrent()) return;
			galleryError.set(err instanceof Error ? err.message : 'Failed to load gallery');
			galleryItems.set([]);
			galleryCreators.set([]);
		} finally {
			if (requestId === loadRequestId && isCurrent()) {
				galleryLoading.set(false);
				// What the list knows already it knows better: a cover or a title can have changed since.
				const here = new Set(get(galleryItems).map((item) => item.id));
				const missing = arrivals.splice(0).filter(({ album, entry }) => !here.has(toGalleryItem(album, entry)?.id ?? ''));
				for (const { album, entry } of missing) showNew(album, entry);
				// The list was read too early for them, or they are gone again.
				if (missing.length > 0) void look(channelId);
			}
		}
	}

	/** A work that was just added here: on the page at once, without reading everything again. */
	function showNew(album: MediaAlbum, entry: MediaAlbumItem): void {
		if (get(galleryError) !== null) return;
		const work = toGalleryItem(album, entry);
		if (!work) return;
		outdated = looks;
		const works = [work, ...get(galleryItems).filter((item) => item.id !== work.id)].sort((a, b) => b.uploadedAt - a.uploadedAt);
		const creators = applyCreatorLabels(works, knownPeople());
		galleryItems.set(works);
		galleryCreators.set(creators);
		readAgain(album.scopeId);
	}

	/** A work that got in without this page: shown if it belongs here. */
	function added(channelId: string, album: MediaAlbum, entry: MediaAlbumItem): void {
		if (disposed || get(galleryChannelId) !== channelId) return;
		// The line is back, so a gallery that did not come can be read now.
		if (get(galleryError) !== null) void loadGallery(channelId);
		else if (get(galleryLoading)) arrivals.push({ album, entry });
		else showNew(album, entry);
	}

	/** Stop. What is not in yet comes back as failed, and another try goes on from there. */
	function stopUploads(): void {
		stops += 1;
		uploads.halt();
	}

	async function uploadGalleryImages(
		channelId: string,
		files: File[],
		channelName?: string,
		spoiler = false,
		/** Hears of every work the moment it is in. */
		onadded?: (album: MediaAlbum, entry: MediaAlbumItem) => void
	): Promise<GalleryUploadResult> {
		const eligible = files.filter(isGalleryFile);
		const result: GalleryUploadResult = {
			uploaded: 0,
			errors: [],
			perFileErrors: [],
			skipped: files.filter((file) => !eligible.includes(file)).map((file) => file.name),
			failed: eligible
		};
		const noteRefusal = (error: unknown) => {
			if (statusOf(error) === 403) result.refused = true;
		};
		if (disposed) {
			result.errors.push('Gallery is no longer open');
			return result;
		}
		// Capture the server up front and never continue against a changed one.
		// Account tolerance mirrors sessionCurrent: same-account token
		// rotation must not strand an in-flight upload.
		const before = snapshotSession();
		const server = before.server;
		const version = generation, stopsBefore = stops;
		const channelMatches = () => {
			const current = get(galleryChannelId);
			return current === null || current === channelId;
		};
		const stillCurrent = () =>
			!disposed && generation === version && stops === stopsBefore && sessionCurrent(server, before.token) && channelMatches();

		const token = getAuthToken();
		if (!token || !channelId) {
			result.errors.push('Not signed in');
			return result;
		}

		let hasAccess: () => boolean = () => true;
		try {
			hasAccess = channelLease(channelId);
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Group access changed';
			result.errors.push(message);
			return result;
		}

		if (eligible.length === 0) {
			result.errors.push('No image or video files selected');
			return result;
		}

		const isCurrent = () => stillCurrent() && hasAccess();
		try {
			if (!stillCurrent()) {
				result.errors.push('Gallery context changed before the upload could start');
				return result;
			}
			const albums = await uploads.orStop(listMediaAlbums(token, 'channel', channelId, GALLERY_ALBUM_LIMIT));
			if (!isCurrent()) {
				result.errors.push('Stopped: the gallery context changed during upload');
				return result;
			}
			let targetAlbum =
				albums.length > 0
					? albums.reduce(
							(latest, album) => (album.updatedAt > latest.updatedAt ? album : latest),
							albums[0]
						)
					: null;
			if (!targetAlbum) {
				targetAlbum = await createMediaAlbum(token, {
					scopeType: 'channel',
					scopeId: channelId,
					name: channelName?.trim() ? channelName.trim() : 'Gallery'
				});
				if (!isCurrent()) {
					result.errors.push('Stopped: the gallery context changed during upload');
					return result;
				}
			}

			for (const file of eligible) {
				if (!isCurrent()) {
					result.errors.push('Stopped: the gallery context changed during upload');
					break;
				}
				try {
					const entry = await uploads.put(channelId, targetAlbum.id, file, { mime: resolveGalleryMime(file), spoiler, isCurrent });
					result.uploaded++;
					// A second try can find it in the album the first one went to.
					const album = albums.find((one) => one.id === entry.albumId) ?? targetAlbum;
					if (get(galleryChannelId) === channelId && isCurrent()) showNew(album, entry);
					onadded?.(album, entry);
					result.failed = result.failed.filter((other) => other !== file);
				} catch (error) {
					noteRefusal(error);
					const message = error instanceof Error ? error.message : `Failed to upload ${file.name}`;
					result.perFileErrors.push({ fileName: file.name, message });
					result.errors.push(`${file.name}: ${message}`);
					if (result.refused) break;
				}
			}
		} catch (error) {
			noteRefusal(error);
			result.errors.push(error instanceof Error ? error.message : 'Failed to upload to gallery');
		}

		// Its works are on the page already, one by one. A gallery that never came is read now; one nobody shows is not.
		if (result.uploaded > 0 && isCurrent() && get(galleryChannelId) === channelId && get(galleryError) !== null) await loadGallery(channelId);

		return result;
	}

	/** Removals somebody has been asked about, or that are on their way. */
	const removals = new Set<string>();
	/**
	 * Take a work out of its album, for everybody, once `ask` says yes. The server decides again who
	 * may. Only the entry in the album goes: the uploaded file stays on the server. Answers true when
	 * the work is gone, false when somebody said no or left the gallery meanwhile, and throws when it is
	 * still there.
	 */
	async function removeWork(work: GalleryItem, ask: () => Promise<boolean>): Promise<boolean> {
		const channelId = get(galleryChannelId);
		if (!channelId || disposed || removals.has(work.id)) return false;
		const current = capture(channelId);
		const hasAccess = channelLease(channelId);
		const here = () => current() && hasAccess();
		const listed = () => get(galleryItems).some((item) => item.id === work.id);
		if (!here() || !listed()) return false;
		removals.add(work.id);
		try {
			if (!(await ask()) || !here()) return false;
			// Somebody else took it out while the question was open.
			if (!listed()) return true;
			const token = getAuthToken();
			if (!token) return false;
			galleryLeaving.update((works) => new Set(works).add(work.id));
			try {
				await deleteMediaAlbumItem(token, work.albumId, work.itemId);
			} catch (error) {
				let gone = statusOf(error) === 404; // somebody else was quicker
				if (!answered(error) && here()) {
					await look(channelId);
					gone = !listed() && !get(galleryError);
				}
				if (!gone) throw error;
			}
			if (!here()) return true;
			takenOut.add(work.id);
			galleryItems.update((items) => items.filter((item) => item.id !== work.id));
			refreshCreators();
			return true;
		} finally {
			removals.delete(work.id);
			galleryLeaving.update((works) => new Set([...works].filter((id) => id !== work.id)));
		}
	}

	/** A whole list that is on its way was asked for before this change: ask again. */
	const readAgain = (channelId: string) => { if (get(galleryLoading)) void loadGallery(channelId); };

	/** Cover a work as a spoiler, or uncover it, for everybody. Throws what the server says against it. */
	async function setSpoiler(work: GalleryItem, spoiler: boolean): Promise<void> {
		const token = getAuthToken();
		const channelId = get(galleryChannelId);
		if (!token || !channelId) return;
		const isCurrent = capture(channelId);
		const saved = await setMediaAlbumItemSpoiler(token, work.albumId, work.itemId, spoiler);
		if (!isCurrent()) return;
		outdated = looks;
		galleryItems.update((items) => items.map((item) => (item.id === work.id ? { ...item, spoiler: saved.spoiler } : item)));
		readAgain(channelId);
	}

	/** New words for a work of one's own, for everybody. False when this gallery was left meanwhile; throws when they were not saved. */
	async function setWords(work: GalleryItem, words: { name: string; caption: string | null }): Promise<boolean> {
		const token = getAuthToken();
		const channelId = get(galleryChannelId);
		if (!token || !channelId) throw new Error('Not signed in');
		const isCurrent = capture(channelId);
		const saved = await setMediaAlbumItemWords(token, work.albumId, work.itemId, words);
		if (!isCurrent()) return false;
		outdated = looks;
		galleryItems.update((items) => items.map((item) => (item.id === work.id ? { ...item, attachmentName: saved.attachmentName, caption: saved.caption } : item)));
		readAgain(channelId);
		return true;
	}

	return {
		galleryItemsStore,
		galleryCreatorsStore,
		galleryLoadingStore,
		galleryErrorStore,
		galleryWarningStore,
		galleryChannelStore,
		galleryLeavingStore: galleryLeaving,
		loadGallery,
		look,
		refresh,
		uploadGalleryImages,
		added,
		stopUploads,
		setSpoiler,
		setWords,
		removeWork,
		refreshCreators,
		dispose
	};
}

// Compatibility facade for non-view callers and presentation helpers.
export const {
	galleryItemsStore,
	galleryCreatorsStore,
	galleryLoadingStore,
	galleryErrorStore,
	galleryWarningStore,
	galleryChannelStore,
	loadGallery,
	uploadGalleryImages,
	refreshCreators
} = createGalleryWorkspace();

export function getGalleryItemKind(mime: string | null): ReturnType<typeof guessGalleryMediaKind> {
	return guessGalleryMediaKind(mime, '');
}

export function getCreatorInitial(username: string): string {
	return username.charAt(0).toUpperCase();
}

/** "3m ago", "yesterday", then the date, in the language of the app. */
export function formatGalleryTime(timestamp: number, locale?: string): string {
	const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days >= 7) {
		const day = new Date(timestamp);
		const year = day.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
		return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year }).format(day);
	}
	const past = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
	if (minutes < 1) return past.format(0, 'second');
	if (hours < 1) return past.format(-minutes, 'minute');
	return days < 1 ? past.format(-hours, 'hour') : past.format(-days, 'day');
}
