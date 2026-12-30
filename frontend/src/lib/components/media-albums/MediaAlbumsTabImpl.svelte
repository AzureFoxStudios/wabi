<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import GalleryWorkWords from '../GalleryWorkWords.svelte';
	import { afterwards, desks, fileIsIn, forgetAll, formWith, leave, left, missed, pickUp, sending, settleIn, type Desk, type Form, type Upload, type Words } from './albumDrafts';
	import { composerPostingBlocked } from '../chat/composerPrivacy';
	import { getMediaAlbumScope } from '../chat/fileHandlers';
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import './MediaAlbumsTabImpl.css';
	import ContextMenu, { type MenuAnchor, type MenuEntry } from '../context-menu/ContextMenu.svelte';
	import EmptyState from '../ui/EmptyState.svelte';
	import Notice from '../ui/Notice.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import AlbumCard from './AlbumCard.svelte';
	import AlbumItemRow from './AlbumItemRow.svelte';
	import AlbumItemsHeader from './AlbumItemsHeader.svelte';
	import AlbumsAgreement from './AlbumsAgreement.svelte';
	import AlbumUploadForm from './AlbumUploadForm.svelte';
	import AlbumViewer from './AlbumViewer.svelte';
	import ScreenshotPipePanel from './ScreenshotPipePanel.svelte';
	import { managesAlbumByRank, mayOfferItemRemoval } from './albumItemRemoval';
	import { answered, pageUploads as uploads, statusOf } from './albumUploads';
	import {
		isImageAlbumItem,
		isVideoAlbumItem,
		readScopeViewPreferences,
		sanitizeAlbumSortMode,
		sanitizeAlbumViewMode,
		sortAlbumsForDisplay,
		writeScopeViewPreferences,
		type AlbumItemSortMode,
		type AlbumItemViewMode
	} from './mediaAlbumHelpers';
	import {
		addMediaAlbumItem,
		createMediaAlbum,
		deleteMediaAlbum,
		deleteMediaAlbumItem,
		listMediaAlbumItems,
		listMediaAlbums,
		reorderMediaAlbumItems,
		setMediaAlbumItemSpoiler,
		setMediaAlbumItemWords,
		type MediaAlbum,
		type MediaAlbumItem,
		type MediaAlbumScopeType
	} from '$lib/api';
	import { markAlbumCreated, markAlbumDeleted } from '$lib/albumLifecycle';
	import { getAuthToken, onAuthSessionCleared, sameSignIn } from '$lib/authSession';
	import { e2eeStatusRevision, ensureE2eeStatus, refreshE2eeStatus, roomAlbumsAgreed, roomContentKeepReason } from '$lib/dm/dmE2eeState';
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { downloadFile, hasTabs, openInTab, showsInTab } from '$lib/fileLinks/takeFile';
	import { fileNameOf, nameForTitle, titleOf } from '$lib/galleryTitle';
	import { isGuestAccount } from '$lib/guestAccount';
	import { albumsCanOpenByAgreement, albumsUnavailable } from '$lib/privacy/contentEgress';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { centerDmChannelId } from '$lib/layoutStoreStates';
	import { mediaAlbumsRoom } from '$lib/mediaAlbumsWorkspace';
	import { channels, currentChannel, currentUser, getDMOtherUser, sendMessage, serverMembers, socket as liveSocket, userLookup, users } from '$lib/socket';
	import { activeServerUrl, getServerUrl, normalizeServerUrl } from '$lib/serverUrl';
	import { coverAgain, isCovered, uncover } from '$lib/spoilers';
	import { isDesktopTauri } from '$lib/tauri-platform';
	import { screenshotState } from '$lib/gameScreenshotPipe';
	import { mediaUrl } from '$lib/mediaUrl';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import { toast } from '$lib/toast';
	import { voiceMemberRole } from '$lib/voiceModerationRank';

	export let variant: 'compact' | 'full' = 'compact';

	// The chat the page was opened from, else what the stage holds: a private chat lies over the channel.
	$: activeChannel = [variant === 'full' ? $mediaAlbumsRoom : '', $centerDmChannelId, $currentChannel]
		.map((id) => (id ? $channels.find((channel) => channel.id === id) : undefined)).find(Boolean) ?? null;
	$: scopeType = (getMediaAlbumScope(activeChannel)?.scopeType ?? 'channel') as MediaAlbumScopeType;
	$: scopeId = activeChannel?.id || '';
	$: scopeKey = scopeId ? `${scopeType}:${scopeId}` : '';
	// Albums are server-readable (file names, captions, the files themselves). A DM or group with
	// experimental encryption enabled or pending, or whose status is still unknown, gets an
	// explanation instead of the create/upload controls (privacy/contentEgress.ts).
	$: albumsKeepReason = scopeId ? roomContentKeepReason(scopeId, activeChannel?.type ?? null, $e2eeStatusRevision) : null;
	// The exception: every member of the conversation agreed to server-readable albums. Then the
	// panel works as usual, and a member can withdraw from it.
	$: albumsAgreedHere = albumsKeepReason !== null && roomAlbumsAgreed(scopeId, $e2eeStatusRevision);
	$: albumsOffHere = albumsKeepReason !== null && !albumsAgreedHere;
	$: albumsOff = albumsKeepReason && !albumsAgreedHere ? albumsUnavailable(albumsKeepReason) : null;
	$: albumsAskAgreement = albumsOffHere && albumsKeepReason !== null && albumsCanOpenByAgreement(albumsKeepReason);
	$: if (scopeType === 'dm' && scopeId) ensureE2eeStatus(scopeId);
	// The agreement changes on other members' devices: ask again whenever this panel opens on a
	// conversation, and when the server says the room changed.
	$: privateRoom = scopeType === 'dm' ? scopeId : '';
	$: if (privateRoom) void refreshE2eeStatus(privateRoom).catch(() => {});
	function onRoomUpdated(payload: { channelId?: string } | null | undefined) {
		if (scopeType === 'dm' && scopeId && payload?.channelId === scopeId) void refreshE2eeStatus(scopeId).catch(() => {});
	}
	$: albumsSocket = $liveSocket;
	let boundAlbumsSocket: { on: Function; off: Function } | null = null;
	$: if (albumsSocket !== boundAlbumsSocket) {
		boundAlbumsSocket?.off('e2ee-room-updated', onRoomUpdated);
		boundAlbumsSocket = albumsSocket;
		boundAlbumsSocket?.on('e2ee-room-updated', onRoomUpdated);
	}
	$: scopeLabel = (() => {
		if (!scopeId) return $_('media_albums.select_channel');
		if (scopeType === 'dm') {
			const name = (activeChannel?.type === 'dm' ? getDMOtherUser(activeChannel, $currentUser, $userLookup)?.username : null) || activeChannel?.name;
			return name ? $_('media_albums.conversation_albums_named', { values: { name } }) : $_('media_albums.conversation_albums');
		}
		return activeChannel?.name ? $_('media_albums.channel_albums_named', { values: { name: activeChannel.name } }) : $_('media_albums.channel_albums');
	})();

	const ITEMS_PER_PAGE = 24;
	/** The server sends an album's first entries along with it. */
	const PREVIEW_ITEMS = 4;

	let albums: MediaAlbum[] = [];
	/** The albums of this room were read once, also when there are none. */
	let albumsRead = false;
	let albumsFault: unknown = null;
	/** What is in each album, as far as it was read here. */
	let itemsOf: Record<number, MediaAlbumItem[]> = {};
	let itemsFault: Record<number, unknown> = {};
	let selectedAlbumId: number | null = null;

	/** Counts readings and own changes. An answer asked for before something newer was shown is thrown away. */
	let clock = 0;
	let albumsAsOf = 0;
	const itemsAsOf = new Map<number, number>();
	/** When the list that was read last had been asked for: it brings the first items of every album. */
	let listAsOf = 0;
	/** The newest reading of each album. */
	const reading = new Map<number, Promise<boolean>>();

	let itemSearchQuery = '';
	let itemSortMode: AlbumItemSortMode = 'newest';
	let itemViewMode: AlbumItemViewMode = 'grid';
	let currentItemsPage = 1;
	let draggingItemId: number | null = null;
	let savingOrder = false;
	/** The picture that is open. `listed`: it was opened from the list, so the arrows go in the list's order. */
	let viewer: { albumId: number; itemId: number; listed: boolean } | null = null;
	/** The menu of an album, or of one item in it. */
	let menu: { albumId: number; itemId?: number; x: number; y: number; under: MenuAnchor | null; opener: HTMLElement } | null = null;

	/** What somebody typed for a new album waits in its room, and for the next file in its album, while they look at another one. */
	let newNames: Words['newNames'] = {};
	let forms: Words['forms'] = {};
	const formOf = (albumId: number): Form => (forms[albumId] ??= { file: null, caption: '', spoiler: false });

	/** What is on its way to the server: an album being made, an album or an item being deleted. */
	let underway: ReadonlySet<string> = new Set();
	async function during(what: string, act: () => Promise<void>): Promise<void> {
		if (underway.has(what)) return;
		underway = new Set(underway).add(what);
		try {
			await act();
		} finally {
			underway = new Set([...underway].filter((other) => other !== what));
		}
	}

	// Closing this page keeps the words for the next one, and one that is open takes them where it has none itself.
	if (!settleIn()) uploads.forget();
	const stopWaiting = left.subscribe(() => pickUp({ newNames, forms }, (words) => { ({ newNames, forms } = words); }));
	const desk: Desk = { forms: () => forms, change: (next) => { forms = next; } };
	desks.add(desk);
	let closed = false;
	/** The names of the albums being made here, by room. */
	const making: Record<string, string> = {};
	let createFault: { name: string; error: unknown } | null = null;

	/**
	 * Everything on this page belongs to one room. Another room, or albums that close, start from nothing;
	 * what was asked for before that and arrives now belongs to nobody here (`thisRoom().open()`).
	 */
	let shownRoom = '';
	let visits = 0;
	/** Rooms on two servers can have the same name and number, so another server or sign-in starts from nothing too. */
	let signIns = 0;
	const stopSignOut = onAuthSessionCleared((server) => { if (server === normalizeServerUrl(getServerUrl())) signIns += 1; });
	let shownSession = '';
	// Each of these lines runs once per round, in this order: whatever reads what enterRoom sets stands below it.
	$: enterRoom(albumsOffHere ? '' : scopeKey, `${signIns} ${$activeServerUrl}`);
	$: isCreating = underway.has(`create ${shownRoom}`);
	$: missedHere = [false, true]
		.map((refused) => ({ refused, files: $missed.filter((one) => one.room.key === shownRoom && !!one.refused === refused) }))
		.filter((some) => some.files.length > 0);
	function enterRoom(key: string, session: string): void {
		if (key === shownRoom && session === shownSession) return;
		if (shownSession && session !== shownSession) {
			uploads.forget();
			forgetAll();
			forms = {};
			newNames = {};
			arranged.clear();
		}
		shownSession = session;
		shownRoom = key;
		visits += 1;
		albums = [];
		albumsRead = false;
		albumsFault = null;
		itemsOf = {};
		itemsFault = {};
		itemsAsOf.clear();
		reading.clear();
		selectedAlbumId = null;
		itemSearchQuery = '';
		currentItemsPage = 1;
		draggingItemId = null;
		viewer = null;
		menu = null;
		rewording = null;
		createFault = null;
		const saved = readScopeViewPreferences(key);
		itemSortMode = sanitizeAlbumSortMode(saved?.sortMode);
		itemViewMode = sanitizeAlbumViewMode(saved?.viewMode);
		if (key) void readAlbums();
	}
	/** `open`: it is still the room on the page. `ours`: still the server and the account it was meant for. */
	type Room = ReturnType<typeof thisRoom>;
	function thisRoom() {
		const visit = visits, server = getServerUrl(), token = getAuthToken() ?? '';
		const ours = () => {
			const now = getAuthToken();
			return !!now && getServerUrl() === server && sameSignIn(token, now);
		};
		return { key: shownRoom, id: scopeId, type: scopeType, open: () => visit === visits && ours(), ours };
	}

	/** The one way an album's items get on the page: its cover and its count go with them. */
	function showItems(albumId: number, items: MediaAlbumItem[], asOf = ++clock): void {
		itemsAsOf.set(albumId, asOf);
		albumsAsOf = Math.max(albumsAsOf, asOf);
		itemsOf = { ...itemsOf, [albumId]: items };
		itemsFault = { ...itemsFault, [albumId]: null };
		albums = albums.map((album) => (album.id === albumId ? { ...album, itemCount: items.length, previewItems: items.slice(0, PREVIEW_ITEMS) } : album));
	}

	/**
	 * Read the albums here and what is in the chosen one. What is shown stays until the answer is there.
	 * Answers false when it was older than what somebody did here meanwhile, so another look is due.
	 */
	async function readAlbums(): Promise<boolean> {
		const token = getAuthToken();
		const room = thisRoom();
		if (!token || !room.key) return true;
		const asked = ++clock;
		try {
			const found = sortAlbumsForDisplay(await listMediaAlbums(token, room.type, room.id, 200));
			if (!room.open()) return true;
			if (asked < albumsAsOf) return albumsRead ? false : readAlbums();
			albumsAsOf = listAsOf = asked;
			albums = found;
			// What was read about an album that is gone, or whose cover the list brings itself, can be old by now.
			// Of the chosen one the list knows at least whether it is empty, and how its first ones are now.
			itemsOf = Object.fromEntries(found.flatMap((album) => {
				const items = itemsOf[album.id];
				if (!items || (album.id !== selectedAlbumId && !coverUnknown(album))) return [];
				const now = new Map((album.previewItems ?? []).map((item) => [item.id, item]));
				return [[album.id, album.itemCount === 0 ? [] : items.map((item) => {
					const fresh = now.get(item.id);
					// The list says nothing about who put it in, and that decides what its menu offers.
					return fresh ? { ...fresh, uploadedBy: fresh.uploadedBy || item.uploadedBy, addedBy: fresh.addedBy ?? item.addedBy } : item;
				})]];
			}));
			if (!albumsRead) selectedAlbumId ??= (found.find((album) => album.isFeatured) ?? found[0])?.id ?? null;
			else if (!found.some((album) => album.id === selectedAlbumId)) selectedAlbumId = null;
			albumsRead = true;
			albumsFault = null;
		} catch (error) {
			if (room.open() && !albums.length) albumsFault = error;
			return true; // The next look tries again. What is on the page stays.
		}
		const chosen = selectedAlbumId;
		const coverless = albums.filter((album) => album.id !== chosen && coverUnknown(album));
		const whole = await Promise.all([...(chosen === null ? [] : [chosen]), ...coverless.slice(0, 18).map((album) => album.id)].map(readItems));
		return whole.every(Boolean);
	}

	function readItems(albumId: number): Promise<boolean> {
		const own: Promise<boolean> = askItems(albumId).then((whole) => {
			if (whole !== 'old') return whole;
			// The list knows more by now, a cover somebody put on for one: whoever asks later is told what it is.
			const newer = reading.get(albumId);
			return newer && newer !== own ? newer : readItems(albumId);
		});
		reading.set(albumId, own);
		return own;
	}
	async function askItems(albumId: number): Promise<boolean | 'old'> {
		const token = getAuthToken();
		const room = thisRoom();
		if (!token || !room.key) return true;
		const asked = ++clock;
		try {
			const { items } = await listMediaAlbumItems(token, albumId, 500);
			if (!room.open()) return true;
			if (asked < listAsOf) return 'old';
			if (asked < (itemsAsOf.get(albumId) ?? 0)) return false;
			showItems(albumId, items, asked);
		} catch (error) {
			if (room.open() && !itemsOf[albumId]?.length) itemsFault = { ...itemsFault, [albumId]: error };
		}
		return true;
	}

	function retryAlbums(): void {
		albumsFault = null;
		void readAlbums();
	}
	function retryItems(albumId: number): void {
		itemsFault = { ...itemsFault, [albumId]: null };
		void readItems(albumId);
	}

	// What others change appears by itself, but not under somebody's hand.
	let live: RoomWatch | undefined;
	onMount(() => {
		live = watchRoom({
			kind: 'gallery',
			channelId: () => shownRoom && scopeId,
			busy: () => !settled,
			look: readAlbums
		});
		return () => live?.stop();
	});
	$: settled = (albumsRead || !!albumsFault) && draggingItemId === null && !savingOrder;
	$: if (settled) live?.settled();

	const isPicture = (item: MediaAlbumItem) => isImageAlbumItem(item) || isVideoAlbumItem(item);
	function coverOf(album: MediaAlbum, known: Record<number, MediaAlbumItem[]>): MediaAlbumItem[] {
		const first = (album.previewItems ?? []).filter(isPicture);
		return (first.length ? first : (known[album.id] ?? []).filter(isPicture)).slice(0, 3);
	}

	/** An album that starts with other files shows no picture yet: its cover is somewhere in the rest. */
	function coverUnknown(album: MediaAlbum): boolean {
		return !coverOf(album, {}).length && album.itemCount > (album.previewItems?.length ?? 0);
	}

	/** Counts what was pressed. A picture that is only here later opens unless something else was pressed meanwhile. */
	let presses = 0;
	function chooseAlbum(albumId: number): Promise<boolean> {
		presses += 1;
		if (selectedAlbumId !== albumId) currentItemsPage = 1;
		selectedAlbumId = albumId;
		return readItems(albumId);
	}

	/** Press an album: an empty one asks for its first file, any other one opens at the picture that was pressed. */
	async function openAlbum(album: MediaAlbum, item = coverOf(album, itemsOf)[0]): Promise<void> {
		const room = thisRoom();
		const read = chooseAlbum(album.id);
		if (album.itemCount === 0) {
			if (mayAdd) pickFile(album.id);
			return;
		}
		if (!item) {
			const press = presses;
			await read;
			if (!room.open() || press !== presses || viewer) return;
			item = (itemsOf[album.id] ?? []).filter(isPicture)[0];
		}
		if (item) viewer = { albumId: album.id, itemId: item.id, listed: false };
	}

	function announcement(album: MediaAlbum, type: MediaAlbumScopeType): string {
		return type === 'dm'
			? `Opened album "${album.name}". Add images from the Albums tab.`
			: `Opened album "${album.name}" for this channel. Add images from the Albums tab.`;
	}

	async function createAlbum(): Promise<void> {
		const token = getAuthToken();
		const room = thisRoom();
		const name = (newNames[room.key] ?? '').trim();
		if (!token || !room.key || !name) return;
		await during(`create ${room.key}`, async () => {
			createFault = null;
			making[room.key] = name;
			const chosen = selectedAlbumId, asked = ++clock;
			const before = albumsRead ? new Set(albums.map((album) => album.id)) : null;
			try {
				const created = await createMediaAlbum(token, { scopeType: room.type, scopeId: room.id, name }).catch(async (error) => {
					// Its answer can get lost after the server made it: look before saying that it failed.
					const now = answered(error) || !before || !room.ours() ? [] : await listMediaAlbums(token, room.type, room.id, 200).catch(() => []);
					const made = now.find((album) => album.name === name && album.createdBy === myId && !before?.has(album.id));
					if (made) return made;
					throw error;
				});
				if (!room.ours()) return;
				if (newNames[room.key]?.trim() === name) newNames = { ...newNames, [room.key]: '' };
				markAlbumCreated(created.name);
				void sendMessage(room.id, announcement(created, room.type), 'text');
				if (!room.open()) return;
				// A look meanwhile may have brought it already, and somebody may have put something in.
				const isKnown = () => albums.some((album) => album.id === created.id);
				if (!isKnown() && albumsAsOf > asked) {
					// The list is newer than the question: somebody may have deleted it again already.
					await readAlbums();
					if (!room.open()) return;
				} else if (!isKnown()) {
					albums = sortAlbumsForDisplay([...albums, created]);
					if (created.itemCount === 0) showItems(created.id, []);
				}
				// Not under an open picture: it would lose the album it belongs to.
				if (selectedAlbumId === chosen && !viewer && isKnown()) {
					if (itemsOf[created.id]) selectedAlbumId = created.id;
					else void chooseAlbum(created.id);
				}
				toast($_('media_albums.created_album', { values: { name: created.name } }));
			} catch (error) {
				if (room.open()) createFault = { name, error };
				else if (room.ours()) toast($_('media_albums.err_create_album', { values: { name } }), { tone: 'error' });
				if (closed && room.ours()) leave({ newNames: { [room.key]: name }, forms: {} }, true);
			}
		});
	}

	let picker: HTMLInputElement | null = null;
	/** What the file picker is open for. `wait`: the file waits in the form until Upload is pressed. */
	let picking: { room: Room; albumId: number; wait: boolean } | null = null;
	function pickFile(albumId: number, wait = false): void {
		if (selectedAlbumId !== albumId) void chooseAlbum(albumId);
		picking = { room: thisRoom(), albumId, wait };
		picker?.click();
	}
	function filePicked(event: Event): void {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		const wanted = picking;
		input.value = '';
		picking = null;
		if (!file || !wanted?.room.ours()) return;
		const form = formOf(wanted.albumId);
		if (wanted.wait) forms = { ...forms, [wanted.albumId]: { ...form, file } };
		// The words typed there belong to the file that waits, if one does.
		else void upload(wanted.room, wanted.albumId, file, form.file ? '' : form.caption.trim(), form.spoiler);
	}

	/** One room, one album, one file: they stay what they were when it was sent, wherever people go meanwhile. */
	async function upload(room: Upload['room'], albumId: number, file: File, caption: string, spoiler: boolean, name?: string): Promise<void> {
		if (!room.key || get(sending).some((one) => one.file === file)) return;
		const waited = !!formWith(file);
		const own: Upload = { room, albumId, album: name ?? albums.find((album) => album.id === albumId)?.name ?? '', file, caption, spoiler };
		sending.update((all) => [...all, own]);
		missed.update((all) => all.filter((one) => one.file !== file));
		const started = clock;
		try {
			const item = await uploads.put(room.id, albumId, file, { caption, spoiler, isCurrent: room.ours });
			if (!room.ours()) return;
			if (waited) fileIsIn(own);
			// The words went along with a file that never stood in the form, so they stand there alone.
			else if (!formOf(albumId).file) forms = { ...forms, [albumId]: afterwards(formOf(albumId), own) };
			// After an answer that got lost it can be found in the album that was tried before.
			const home = item.albumId ?? albumId;
			toast($_('media_albums.added_to_album', { values: { file: file.name, album: albums.find((album) => album.id === home)?.name ?? own.album } }));
			if (!isHere(room)) return;
			// Whatever was read or done there since can know more about it: covered by now, or gone again.
			if (itemsOf[home] && (itemsAsOf.get(home) ?? 0) <= started) showItems(home, [...itemsOf[home].filter((other) => other.id !== item.id), item]);
			else void readItems(home);
		} catch (error) {
			console.error('[albums] a file was not added', error);
			if (room.ours()) missed.update((all) => [...all, { ...own, refused: statusOf(error) === 403 }]);
			// Somebody who went elsewhere, or has a picture open over the page, hears it as well.
			if (room.ours() && (!isHere(room) || viewer)) toast($_('media_albums.err_upload_file', { values: { file: file.name, album: own.album } }), { tone: 'error' });
		} finally {
			sending.update((all) => all.filter((one) => one !== own));
		}
	}

	/** Another try, with what stands in the form by now if the file still waits there. */
	function retry({ room, albumId, file, caption, spoiler, album }: Upload): void {
		const form = formWith(file) ?? { caption, spoiler };
		void upload(room, albumId, file, form.caption.trim(), form.spoiler, album);
	}

	/** The room is on the page, if again after another one. */
	const isHere = (room: Upload['room']) => room.key === shownRoom && room.ours();

	$: myId = typeof $currentUser?.dbUserId === 'number' ? $currentUser.dbUserId : null;
	/** Who may talk here may make albums here. */
	$: mayCreate = !composerPostingBlocked(activeChannel?.type, $currentUser?.highestRole);
	/** Guests send no files. */
	$: mayAdd = mayCreate && !isGuestAccount($currentUser);
	// Server staff have no override inside private conversations.
	$: staffRole = scopeType === 'dm' ? null : $currentUser?.highestRole;
	$: roleOf = (person: number) => voiceMemberRole(String(person), $users, $serverMembers);
	/** Whose album it is, and staff above them: they delete it and arrange what is in it. */
	$: mayDeleteAlbum = (album: MediaAlbum): boolean => managesAlbumByRank(album.createdBy, myId, staffRole, roleOf(album.createdBy), $staffPeerActions.adminsOnAdmins);
	$: mayArrange = (album: MediaAlbum): boolean => mayCreate && managesAlbumByRank(album.createdBy, myId, staffRole, roleOf(album.createdBy));
	$: canDeleteItem = (item: MediaAlbumItem, album: MediaAlbum | null): boolean =>
		mayOfferItemRemoval(item, album?.createdBy ?? null, myId, staffRole, roleOf(item.uploadedBy));

	/** The gallery's name for the same item, so what is open there is open here. */
	const spoilerId = (item: MediaAlbumItem) => `album-${item.albumId}-item-${item.id}`;
	$: roomCovered = $channels.find((channel) => channel.id === scopeId)?.forceSpoiler === true;
	$: coveredNow = (item: MediaAlbumItem) => $isCovered(spoilerId(item), item.spoiler, roomCovered);
	/** The name can give away what the cover hides. */
	$: nameOf = (item: MediaAlbumItem) => (coveredNow(item) ? $_('gallery.spoiler') : item.attachmentName);

	/** What the server answered about one item. Read again when somebody may have changed it once more since. */
	function showChanged({ albumId, id }: MediaAlbumItem, asked: number, changed: Partial<MediaAlbumItem>): void {
		if (Math.max(listAsOf, itemsAsOf.get(albumId) ?? 0) > asked) void readItems(albumId);
		else if (itemsOf[albumId]) showItems(albumId, itemsOf[albumId].map((item) => (item.id === id ? { ...item, ...changed } : item)));
	}

	async function toggleSpoiler(item: MediaAlbumItem): Promise<void> {
		const token = getAuthToken();
		const room = thisRoom();
		if (!token) return;
		try {
			const asked = ++clock;
			const saved = await setMediaAlbumItemSpoiler(token, item.albumId, item.id, !item.spoiler);
			if (saved.spoiler) coverAgain(spoilerId(item));
			if (room.open()) showChanged(item, asked, { spoiler: saved.spoiler });
		} catch (error) {
			console.error('[albums] the spoiler mark was not changed', error);
			toast($_('gallery.spoiler_failed'), { tone: 'error' });
		}
	}

	/** Whether what was to be deleted is gone although no yes came: somebody else was quicker, or the answer got lost. */
	async function isGone(error: unknown, look: () => Promise<boolean>): Promise<boolean> {
		return statusOf(error) === 404 || (!answered(error) && (await look().catch(() => false)));
	}

	async function removeAlbum(album: MediaAlbum): Promise<void> {
		const token = getAuthToken();
		const room = thisRoom();
		const question = splitQuestion($_('media_albums.confirm_delete_album', { values: { name: album.name } }));
		if (!token || underway.has(`album ${album.id}`)) return;
		if (!(await confirmAction({ ...question, confirm: $_('ask.delete'), cancel: $_('common.cancel'), danger: true })) || !room.open()) return;
		await during(`album ${album.id}`, async () => {
			try {
				await deleteMediaAlbum(token, album.id).catch(async (error) => {
					if (!(await isGone(error, async () => room.ours() && !(await listMediaAlbums(token, room.type, room.id, 200)).some((one) => one.id === album.id)))) throw error;
				});
				// Chat cards about it match by name (albumLifecycle.ts).
				markAlbumDeleted(album.id, album.name);
				if (room.ours()) toast($_('media_albums.deleted_album', { values: { name: album.name } }));
				if (!room.open()) return;
				albumsAsOf = ++clock;
				if (viewer?.albumId === album.id) viewer = null;
				albums = albums.filter((one) => one.id !== album.id);
				if (selectedAlbumId !== album.id) return;
				selectedAlbumId = null;
				if (albums.length) void chooseAlbum(albums[0].id);
			} catch (error) {
				console.error('[albums] an album was not deleted', error);
				toast($_('media_albums.err_delete_album'), { tone: 'error' });
			}
		});
	}

	async function removeItem(item: MediaAlbumItem, album: MediaAlbum): Promise<void> {
		const token = getAuthToken();
		const room = thisRoom();
		const question = splitQuestion($_('media_albums.confirm_delete_item', { values: { name: nameOf(item) } }));
		const name = nameOf(item);
		if (!token || underway.has(`item ${item.id}`)) return;
		if (!(await confirmAction({ ...question, confirm: $_('ask.delete'), cancel: $_('common.cancel'), danger: true })) || !room.open()) return;
		await during(`item ${item.id}`, async () => {
			try {
				await deleteMediaAlbumItem(token, album.id, item.id).catch(async (error) => {
					if (!(await isGone(error, async () => room.ours() && !(await listMediaAlbumItems(token, album.id, 500)).items.some((one) => one.id === item.id)))) throw error;
				});
				if (room.ours()) toast($_('media_albums.removed_from_album', { values: { file: name, album: album.name } }));
				if (room.open() && itemsOf[album.id]) showItems(album.id, itemsOf[album.id].filter((one) => one.id !== item.id));
			} catch (error) {
				console.error('[albums] an item was not deleted', error);
				toast($_('media_albums.err_delete_item'), { tone: 'error' });
			}
		});
	}

	/** Orders somebody dragged that the server has not been told yet. */
	const arranged = new Map<number, { room: Room; order: number[] }>();
	function dropOn(target: MediaAlbumItem, album: MediaAlbum): void {
		const items = itemsOf[album.id] ?? [];
		const from = items.findIndex((item) => item.id === draggingItemId);
		const to = items.findIndex((item) => item.id === target.id);
		draggingItemId = null;
		if (!canDragReorderItems || from < 0 || to < 0 || from === to) return;
		const next = items.filter((item) => item !== items[from]);
		next.splice(to, 0, items[from]);
		showItems(album.id, next);
		arranged.set(album.id, { room: thisRoom(), order: next.map((item) => item.id) });
		void saveOrders();
	}
	async function saveOrders(): Promise<void> {
		if (savingOrder) return; // the loop takes what was dragged meanwhile
		savingOrder = true;
		for (let next = arranged.entries().next().value; next; next = arranged.entries().next().value) {
			const [albumId, { room, order }] = next;
			arranged.delete(albumId);
			const token = getAuthToken();
			if (!token || !room.ours()) continue;
			const asked = ++clock;
			try {
				const saved = await reorderMediaAlbumItems(token, albumId, order);
				if (!room.open() || arranged.has(albumId)) continue;
				// Something came in or went meanwhile, which this answer may not know.
				if (asked < (itemsAsOf.get(albumId) ?? 0)) await readItems(albumId);
				else showItems(albumId, saved, asked);
			} catch (error) {
				console.error('[albums] an order was not saved', error);
				if (arranged.has(albumId)) continue; // a newer one is on its way
				toast($_('media_albums.err_save_order'), { tone: 'error' });
				if (room.open()) await readItems(albumId);
			}
		}
		savingOrder = false;
	}

	$: selectedAlbum = albums.find((album) => album.id === selectedAlbumId) ?? null;
	$: if (selectedAlbum && !forms[selectedAlbum.id]) forms = { ...forms, [selectedAlbum.id]: formOf(selectedAlbum.id) };
	/** Null until they are here: nobody knows yet what is in it. */
	$: albumItems = selectedAlbum ? itemsOf[selectedAlbum.id] ?? null : null;
	$: normalizedItemSearch = itemSearchQuery.trim().toLowerCase();
	$: isManualSortMode = itemSortMode === 'manual';
	/** The server puts no longer list in order. */
	const MOST_ARRANGED = 200;
	$: canDragReorderItems = isManualSortMode && !normalizedItemSearch && !!selectedAlbum && mayArrange(selectedAlbum) && (albumItems?.length ?? 0) <= MOST_ARRANGED;
	$: arrangeHint = (albumItems?.length ?? 0) > MOST_ARRANGED ? 'media_albums.too_many_to_arrange' : normalizedItemSearch ? 'media_albums.clear_search_reorder' : 'media_albums.drag_to_reorder';
	// A covered one is found and sorted by what is seen of it, not by its name.
	$: filteredAlbumItems = (albumItems ?? [])
		.filter((item) => !normalizedItemSearch || `${nameOf(item)}\n${coveredNow(item) ? '' : item.caption || ''}`.toLowerCase().includes(normalizedItemSearch))
		.sort((a, b) => {
			if (itemSortMode === 'manual') return 0;
			if (itemSortMode === 'name') return nameOf(a).localeCompare(nameOf(b));
			return itemSortMode === 'oldest' ? a.uploadedAt - b.uploadedAt : b.uploadedAt - a.uploadedAt;
		});
	$: totalItemPages = isManualSortMode ? 1 : Math.max(1, Math.ceil(filteredAlbumItems.length / ITEMS_PER_PAGE));
	$: itemsPage = Math.min(currentItemsPage, totalItemPages);
	$: pagedAlbumItems = isManualSortMode ? filteredAlbumItems : filteredAlbumItems.slice((itemsPage - 1) * ITEMS_PER_PAGE, itemsPage * ITEMS_PER_PAGE);

	function arrange(sortMode: AlbumItemSortMode, viewMode: AlbumItemViewMode): void {
		if (sortMode !== itemSortMode) currentItemsPage = 1;
		itemSortMode = sortMode;
		itemViewMode = viewMode;
		writeScopeViewPreferences(shownRoom, { sortMode, viewMode });
	}

	$: viewerAlbum = viewer ? albums.find((album) => album.id === viewer?.albumId) ?? null : null;
	/** At once with what the cover knows; the rest joins as soon as it is here. */
	$: viewerWhole = viewer && viewerAlbum ? itemsOf[viewer.albumId] ?? viewerAlbum.previewItems ?? [] : [];
	// Renamed or covered it can drop out of what was searched for, and is still there: then the arrows go through all of them.
	$: viewerItems = (viewerAlbum && viewer?.listed && filteredAlbumItems.some((item) => item.id === viewer?.itemId) ? filteredAlbumItems : viewerWhole).filter(isPicture);
	$: viewerIndex = viewerItems.findIndex((item) => item.id === viewer?.itemId);
	$: if (viewer && viewerIndex < 0) closeOnNothing();
	function closeOnNothing(): void {
		viewer = null;
		toast($_('album_viewer.removed'));
	}

	function openMenu(albumId: number, event: MouseEvent, opener: HTMLElement, itemId?: number): void {
		const { left, top, right, bottom } = opener.getBoundingClientRect();
		// The keyboard's menu key can come without a place of its own.
		const atPointer = event.type === 'contextmenu' && (event.clientX > 0 || event.clientY > 0);
		menu = { albumId, itemId, x: event.clientX, y: event.clientY, under: atPointer ? null : { left, top, right, bottom }, opener };
	}
	function closeMenu(): void { menu = null; }
	$: menuAlbum = menu ? albums.find((album) => album.id === menu?.albumId) ?? null : null;
	$: menuItem = menu?.itemId === undefined ? null : itemsOf[menu.albumId]?.find((item) => item.id === menu?.itemId) ?? null;
	$: if (menu && (!menuAlbum || (menu.itemId !== undefined && !menuItem))) closeMenu();
	$: menuItems = !menuAlbum ? [] : menuItem ? [...openEntry(menuItem), ...itemActions(menuItem)] : albumActions(menuAlbum, mayAdd, mayDeleteAlbum(menuAlbum));

	/** An item's menu starts with what a press on it does. */
	$: openEntry = (item: MediaAlbumItem): MenuEntry[] => coveredNow(item)
		? [{ id: 'open', label: $_('gallery.uncover'), icon: 'eye', onSelect: () => uncover(spoilerId(item)) }]
		: isImageAlbumItem(item) || isVideoAlbumItem(item)
			? [{ id: 'open', label: $_('common.open'), icon: 'expand', onSelect: () => { viewer = { albumId: item.albumId, itemId: item.id, listed: true }; } }]
			: [];
	/** What can be done with an item, in the list and in the viewer: the order of the gallery's menu. */
	$: itemActions = (item: MediaAlbumItem): MenuEntry[] => {
		const album = albums.find((one) => one.id === item.albumId);
		const address = plainUploadUrl(mediaUrl(item.attachmentUrl));
		return [
			// A tab shows the bare file: that has no cover, and it takes a browser that can show it.
			...(hasTabs() && !coveredNow(item) && showsInTab(address) ? [{ id: 'tab', label: $_('messages.viewer.open_new_tab'), icon: 'externalLink' as const, onSelect: () => openInTab(address) }] : []),
			{ id: 'download', label: $_('context_menu.download'), icon: 'download', onSelect: () => downloadFile(address, fileNameOf(item)) },
			...(mayAdd && myId !== null && (item.addedBy ?? item.uploadedBy) === myId ? [{ id: 'words', label: $_('gallery.edit_words'), icon: 'pencil' as const, onSelect: () => { rewording = item; } }] : []),
			...(album && canDeleteItem(item, album) ? [
				...(mayCreate ? [{ id: 'spoiler', label: $_(item.spoiler ? 'gallery.unmark_spoiler' : 'gallery.mark_spoiler'), icon: item.spoiler ? 'eye' as const : 'eyeOff' as const, onSelect: () => toggleSpoiler(item) }] : []),
				{ id: 'delete', label: $_('ask.delete'), icon: 'trash' as const, danger: true, disabled: underway.has(`item ${item.id}`), onSelect: () => removeItem(item, album) }
			] : [])
		];
	};

	/** The item whose title and caption are being changed. */
	let rewording: MediaAlbumItem | null = null;
	async function saveWords(item: MediaAlbumItem, title: string, caption: string): Promise<void> {
		const token = getAuthToken();
		const room = thisRoom();
		if (!token) throw new Error('Not signed in');
		const asked = ++clock;
		const saved = await setMediaAlbumItemWords(token, item.albumId, item.id, { name: nameForTitle(item, title), caption: caption || null });
		if (!room.ours()) return;
		toast($_('gallery.words_saved'));
		if (room.open()) showChanged(item, asked, { attachmentName: saved.attachmentName, caption: saved.caption });
	}
	function albumActions(album: MediaAlbum, adds: boolean, deletes: boolean): MenuEntry[] {
		return [
			{ id: 'open', label: $_('media_albums.open_album'), icon: 'image', onSelect: () => void chooseAlbum(album.id) },
			...(adds ? [{ id: 'add', label: $_('media_albums.add_file'), icon: 'plus' as const, onSelect: () => pickFile(album.id) }] : []),
			...(deletes ? [{ id: 'delete', label: $_('media_albums.delete_album'), icon: 'trash' as const, danger: true, onSelect: () => void removeAlbum(album) }] : [])
		];
	}

	// A developer instrument (§9.4): adding an item by URL and MIME type is for dev builds only.
	let byAddress = { url: '', name: '', mime: '', caption: '' };
	async function addByAddress(albumId: number): Promise<void> {
		const token = getAuthToken();
		const { url, name, mime, caption } = byAddress;
		if (!token || !url.trim() || !name.trim()) return;
		await during('address', async () => {
			try {
				await addMediaAlbumItem(token, albumId, { attachmentUrl: url.trim(), attachmentName: name.trim(), attachmentMime: mime.trim() || null, caption: caption.trim() || null });
				byAddress = { url: '', name: '', mime: '', caption: '' };
				await readItems(albumId);
			} catch (error) {
				console.error('[albums] an address was not added', error);
				toast($_('media_albums.err_add_item'), { tone: 'error' });
			}
		});
	}

	onDestroy(() => {
		if (variant === 'full') mediaAlbumsRoom.set('');
		stopWaiting();
		desks.delete(desk);
		closed = true;
		// What is on its way took its words along: they come back if it does not get through. What was typed after that stays.
		const going = get(sending);
		const still = ([albumId, form]: [string, Form]): [string, Form] => {
			const own = going.find((one) => (form.file ? one.file === form.file : String(one.albumId) === albumId && one.caption === form.caption.trim() && one.spoiler === form.spoiler));
			return [albumId, own ? afterwards(form, own) : form];
		};
		leave({
			newNames: Object.fromEntries(Object.entries(newNames).filter(([key, name]) => !(underway.has(`create ${key}`) && making[key] === name.trim()))),
			forms: Object.fromEntries(Object.entries(forms).map(still))
		});
		visits += 1;
		shownRoom = '';
		stopSignOut();
		boundAlbumsSocket?.off('e2ee-room-updated', onRoomUpdated);
		boundAlbumsSocket = null;
	});

	$: sortOptions = [
		{ value: 'manual', label: $_('media_albums.sort_manual') },
		{ value: 'newest', label: $_('media_albums.sort_newest') },
		{ value: 'oldest', label: $_('media_albums.sort_oldest') },
		{ value: 'name', label: $_('messages.zip_preview.sort.name_asc') }
	];
	$: viewOptions = [
		{ value: 'grid' as const, label: $_('wb.pattern_grid') },
		{ value: 'list' as const, label: $_('media_albums.list') }
	];
</script>

<div class="media-albums-tab" class:media-albums-full={variant === 'full'}>
	<p class="scope-label">{scopeLabel}{#if variant !== 'full'}{` · ${$_('media_albums.scope_hint')}`}{/if}</p>

	{#if !getAuthToken()}
		<EmptyState icon="lock" title={$_('media_albums.sign_in')} as="p" />
	{:else if albumsAskAgreement}
		<AlbumsAgreement channelId={scopeId} variant="panel" />
	{:else if albumsOff}
		<div role={albumsKeepReason === 'checking' ? 'status' : undefined}>
			<EmptyState icon="image" title={albumsOff.title} text={albumsOff.text} />
		</div>
	{:else}
		{#if albumsAgreedHere}
			<AlbumsAgreement channelId={scopeId} variant="open" />
		{/if}
		{#if mayCreate}
		<form class="create-row" on:submit|preventDefault={() => void createAlbum()}>
			<input class="w-field" type="text" bind:value={newNames[shownRoom]} placeholder={$_('media_albums.new_album_name')} aria-label={$_('media_albums.new_album_name')} maxlength="80" />
			<button type="submit" class="w-btn" aria-busy={isCreating} disabled={!scopeId || !newNames[shownRoom]?.trim() || isCreating}>{isCreating ? $_('media_albums.creating') : $_('media_albums.create')}</button>
		</form>
		{/if}

		{#if createFault || missedHere.length > 0}
			<!-- It stays in sight: the upload that failed may have been started further down. -->
			<div class="album-told">
				{#if createFault}
					<Notice title={$_('media_albums.err_create_album', { values: { name: createFault.name } })} text={statusOf(createFault.error) === 403 ? $_('gallery.not_uploaded_refused') : undefined} error={createFault.error} ondismiss={() => (createFault = null)} dismissLabel={$_('common.close')} />
				{/if}
				{#each missedHere as { refused, files } (refused)}
					<!-- An album that is gone takes nothing any more. -->
					{@const again = refused || !mayAdd ? [] : files.filter((one) => albums.some((album) => album.id === one.albumId))}
					<Notice class="album-missed" title={$_('gallery.not_uploaded')} onretry={again.length ? () => again.forEach(retry) : undefined} retryLabel={$_('common.retry')} ondismiss={() => missed.update((all) => all.filter((one) => !files.includes(one)))} dismissLabel={$_('common.close')}>
						<span class="album-files">{files.map((one) => `${one.file.name} (${one.album})`).join(', ')}</span>
						{$_(refused || !mayAdd ? 'gallery.not_uploaded_refused' : 'gallery.not_uploaded_text')}
					</Notice>
				{/each}
			</div>
		{/if}

		{#if albums.length > 0}
			<ul class="album-list">
				{#each albums as album (album.id)}
					<AlbumCard
						{album}
						selected={selectedAlbumId === album.id}
						uploading={$sending.some((one) => one.albumId === album.id)}
						previewItems={coverOf(album, itemsOf)}
						covered={coveredNow}
						canAdd={mayAdd}
						canDelete={mayDeleteAlbum(album)}
						onOpen={(item) => void openAlbum(album, item)}
						onContextMenu={(event, opener) => openMenu(album.id, event, opener)}
						onAdd={() => pickFile(album.id)}
						onDelete={() => void removeAlbum(album)}
					/>
				{/each}
			</ul>
		{:else if albumsFault}
			<Notice title={$_('media_albums.err_load_albums')} error={albumsFault} onretry={retryAlbums} retryLabel={$_('common.retry')} />
		{:else if albumsRead}
			<EmptyState icon="image" title={scopeType === 'dm' ? $_('media_albums.no_albums_dm') : $_('media_albums.no_albums_channel')} text={mayCreate ? $_('media_albums.create_hint') : undefined} />
		{:else}
			<span class="w-loadline" role="progressbar" aria-label={$_('media_albums.loading_albums')}></span>
		{/if}

		<ContextMenu
			open={!!menu && !!menuAlbum}
			x={menu?.x ?? 0}
			y={menu?.y ?? 0}
			anchor={menu?.under ?? null}
			items={menuItems}
			ariaLabel={$_(menuItem ? 'messages.viewer.more_actions' : 'media_albums.album_actions')}
			headerLabel={menuItem ? nameOf(menuItem) : menuAlbum?.name ?? null}
			returnFocus={menu?.opener ?? null}
			onClose={closeMenu}
		/>
		<input class="album-file-input" type="file" accept="image/*,video/*,audio/*,.zip,.pdf,.txt,.md" tabindex="-1" aria-hidden="true" bind:this={picker} on:change={filePicked} />

		{#if selectedAlbum}
			{@const album = selectedAlbum}
			<div class="items-section">
				<AlbumItemsHeader
					{album}
					canAdd={mayAdd}
					canDelete={mayDeleteAlbum(album)}
					isDeleting={underway.has(`album ${album.id}`)}
					onDelete={() => void removeAlbum(album)}
					onAddMedia={() => pickFile(album.id)}
				/>

				{#if mayAdd && forms[album.id]}
				{@const { file, caption, spoiler } = forms[album.id]}
				<AlbumUploadForm
					{file}
					bind:caption={forms[album.id].caption}
					bind:spoiler={forms[album.id].spoiler}
					isUploading={$sending.some((one) => one.file === file)}
					onPick={() => pickFile(album.id, true)}
					onUpload={() => file && void upload(thisRoom(), album.id, file, caption.trim(), spoiler)}
				/>
				{/if}

				<!-- Whoever may not add here any more can still stop it. -->
				{#if isDesktopTauri() && (mayAdd || $screenshotState.target?.albumId === album.id)}
					<ScreenshotPipePanel channelId={scopeId} conversation={albumsKeepReason !== null} albumId={album.id} albumName={album.name} />
				{/if}

				{#if import.meta.env.DEV && mayAdd}
				<details class="debug-add-item">
					<summary>{$_('media_albums.advanced')}</summary>
					<div class="debug-form">
						<input class="w-field" type="text" bind:value={byAddress.url} placeholder={$_('media_albums.attachment_url')} />
						<input class="w-field" type="text" bind:value={byAddress.name} placeholder={$_('media_albums.attachment_name')} />
						<input class="w-field" type="text" bind:value={byAddress.mime} placeholder={$_('media_albums.mime_optional')} />
						<input class="w-field" type="text" bind:value={byAddress.caption} placeholder={$_('media_albums.caption_optional')} />
						<button type="button" class="w-btn" on:click={() => void addByAddress(album.id)} disabled={underway.has('address') || !byAddress.url.trim() || !byAddress.name.trim()}>
							{underway.has('address') ? $_('media_albums.adding') : $_('media_albums.add')}
						</button>
					</div>
				</details>
				{/if}

				{#if albumItems && albumItems.length > 0}
					<div class="item-toolbar">
						<input class="w-field" type="search" bind:value={itemSearchQuery} on:input={() => (currentItemsPage = 1)} placeholder={$_('media_albums.search_items')} aria-label={$_('media_albums.search_items')} />
						<Select ariaLabel={$_('media_albums.sort')} options={sortOptions} value={itemSortMode} onchange={(value) => arrange(sanitizeAlbumSortMode(value), itemViewMode)} />
						<Segmented label={$_('media_albums.view')} options={viewOptions} value={itemViewMode} onchange={(value) => arrange(itemSortMode, sanitizeAlbumViewMode(value))} />
					</div>

					<div class="item-toolbar-summary">
						{$_('media_albums.showing', { values: { shown: pagedAlbumItems.length, total: filteredAlbumItems.length } })}
						{#if isManualSortMode && mayArrange(album)}
							&middot; {$_(arrangeHint)}
						{/if}
						{#if savingOrder}
							&middot; {$_('media_albums.saving_order')}
						{/if}
					</div>
				{/if}

				{#if itemsFault[album.id]}
					<Notice title={$_('media_albums.err_load_items')} error={itemsFault[album.id]} onretry={() => retryItems(album.id)} retryLabel={$_('common.retry')} />
				{:else if !albumItems}
					<span class="w-loadline" role="progressbar" aria-label={$_('media_albums.loading_items')}></span>
				{:else if filteredAlbumItems.length === 0}
					<p class="album-note">{$_(albumItems.length === 0 ? 'media_albums.no_items' : 'media_albums.no_items_match')}</p>
				{:else}
					<div class="item-list" class:grid-view={itemViewMode === 'grid'} role="list">
						{#each pagedAlbumItems as item (item.id)}
							<AlbumItemRow
								{item}
								dragging={draggingItemId === item.id}
								canDrag={canDragReorderItems}
								deleting={underway.has(`item ${item.id}`)}
								covered={coveredNow(item)}
								onUncover={() => uncover(spoilerId(item))}
								onOpen={() => (viewer = { albumId: album.id, itemId: item.id, listed: true })}
								onMenu={(event, opener) => openMenu(album.id, event, opener, item.id)}
								onDragStart={() => (draggingItemId = item.id)}
								onDragEnd={() => (draggingItemId = null)}
								onDrop={() => dropOn(item, album)}
							/>
						{/each}
					</div>
				{/if}
				{#if totalItemPages > 1}
					<div class="pagination-row">
						<button type="button" class="w-btn w-btn--sm" on:click={() => (currentItemsPage = itemsPage - 1)} disabled={itemsPage <= 1}>
							{$_('messages.viewer.previous')}
						</button>
						<span>{$_('media_albums.page_of', { values: { current: itemsPage, total: totalItemPages } })}</span>
						<button type="button" class="w-btn w-btn--sm" on:click={() => (currentItemsPage = itemsPage + 1)} disabled={itemsPage >= totalItemPages}>
							{$_('messages.viewer.next')}
						</button>
					</div>
				{/if}
			</div>
		{/if}

		{#if viewer && viewerIndex >= 0}
			{@const albumId = viewer.albumId}
			<AlbumViewer
				albumName={viewerAlbum?.name ?? ''}
				items={viewerItems}
				index={viewerIndex}
				whole={!!itemsOf[albumId]}
				covered={coveredNow}
				{itemActions}
				onStep={(item) => { if (viewer) viewer = { ...viewer, itemId: item.id }; }}
				onUncover={(item) => uncover(spoilerId(item))}
				onClose={() => (viewer = null)}
				onAddMedia={mayAdd ? () => pickFile(albumId) : undefined}
			/>
		{/if}

		{#if rewording}
			{@const item = rewording}
			<GalleryWorkWords title={titleOf(item)} caption={item.caption ?? ''} save={(title, caption) => saveWords(item, title, caption)} onclose={() => (rewording = null)} />
		{/if}
	{/if}
</div>
