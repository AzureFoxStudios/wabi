<script context="module" lang="ts">
	/** The gallery somebody pressed last, or opened in the middle since. A press on an empty spot leaves the focus on the page itself. */
	let pressedIn: Element | null = null;
	const galleryAround = (node: unknown): Element | null => node instanceof Element ? node.closest('.gallery-channel') : null;
</script>

<script lang="ts">
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { isWaiting, plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { downloadFile, hasTabs, isOwnDrag, markOwnDrag, openInTab, showsInTab } from '$lib/fileLinks/takeFile';
	import { onDestroy, onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
	import { currentChannel, currentUser, channels, serverMembers, users } from '$lib/socket';
	import {
		createGalleryWorkspace,
		formatGalleryTime,
		getCreatorInitial,
		GALLERY_RECENT_COUNT,
		isGalleryFile,
		type GalleryItem,
		type GalleryCreator,
	} from '$lib/galleryStore';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	const galleryWorkspace = createGalleryWorkspace();
	const {
		galleryItemsStore,
		galleryCreatorsStore,
		galleryLoadingStore,
		galleryErrorStore,
		galleryWarningStore,
		galleryChannelStore,
		galleryLeavingStore,
		loadGallery,
		look,
		refresh,
		added,
		setSpoiler,
		setWords,
		removeWork,
		refreshCreators,
	} = galleryWorkspace;
	import {
		filterGalleryItems,
		orderGalleryByUploader,
		splitGallerySections,
		galleryViewState,
		guessGalleryMediaKind,
	} from '$lib/galleryFilter';
	import { _, dateLocale } from '$lib/i18n';
	import { inkFor } from '$lib/theme/identity';
	import { confirmAction } from '$lib/confirm';
	import ContextMenu, { type MenuAnchor, type MenuEntry } from './context-menu/ContextMenu.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Icon from './ui/Icon.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import Segmented from './ui/Segmented.svelte';
	import SpoilerCover from './ui/SpoilerCover.svelte';
	import Switch from './ui/Switch.svelte';
	import GalleryLightbox from './GalleryLightbox.svelte';
	import GalleryWorkWords from './GalleryWorkWords.svelte';
	import ProfileMedia from './ProfileMedia.svelte';
	import { mayOfferItemRemoval } from './media-albums/albumItemRemoval';
	import { MediaAlbumApiError } from '$lib/api/albums';
	import { addToGallery, dismissUploads, galleryUploads, onWorkAdded, showUploadsOf, stopUploads, type Wish } from '$lib/galleryUploads';
	import { findWorkRoom, listedGalleryRef, sharedGalleryRef } from '$lib/galleryRef';
	import { fileNameOf, labelOf, nameForTitle, titleOf } from '$lib/galleryTitle';
	import { isGuestAccount } from '$lib/guestAccount';
	import { coverAgain, isCovered, isCoveredForAll, uncover } from '$lib/spoilers';
	import { toast } from '$lib/toast';
	import { initObjectRefRegistry, registerObjectRef } from '$lib/objectRefRegistry';
	import { openShareModal } from '$lib/shareStore';
	import { buildShareLink, buildShareRefText, copyToClipboard } from '$lib/shareToChannel';
	import { pendingNav, takePendingNav, type NavRef } from '$lib/pendingNav';
	import { navigateToRef } from '$lib/navigateToRef';
	import { openModelAssetAt } from '$lib/modelOpenActions';
	import { mediaUrl } from '$lib/mediaUrl';
	import { listedPicture } from '$lib/listedPicture';
	import { openReaderDocument } from '$lib/readerWorkspace';
	import { isBookFile } from '$lib/bookFile';
	import { openUploadedBook } from '$lib/openBook';
	import type { GalleryMediaTypeFilter } from '$lib/galleryFilter';

	export let channelId: string | undefined = undefined;
	export let preview = false;
	export let previewWorkId: string | undefined = undefined;
	$: effectiveChannel = channelId || $currentChannel;

	$: allItems = $galleryItemsStore;
	$: allCreators = $galleryCreatorsStore;
	$: isLoading = $galleryLoadingStore;
	$: error = $galleryErrorStore;
	$: warning = $galleryWarningStore;

	let activeTypeFilter: GalleryMediaTypeFilter = 'all';
	let activeCreatorFilter: GalleryCreator | null = null;
	let searchQuery = '';
	let lightboxVisible = false;
	let lightboxIndex = 0;
	let lightboxItems: GalleryItem[] = [];
	/** Works this person is taking out, so the viewer closes without a word when they go. */
	const takingOut = new Set<string>();
	$: syncViewer(allItems, !isLoading && !error);
	/**
	 * The viewer keeps its order while others add works, and shows each one as it is now. `whole`: the list
	 * is here. Works of an album that did not load are still in it, so one that is missing is gone.
	 */
	function syncViewer(works: GalleryItem[], whole: boolean) {
		const open = lightboxVisible ? lightboxItems[lightboxIndex] : undefined;
		if (!open) return;
		const latest = new Map(works.map((item) => [item.id, item]));
		lightboxItems = lightboxItems.flatMap((item) => latest.get(item.id) ?? (whole || takingOut.has(item.id) ? [] : item));
		const index = lightboxItems.findIndex((item) => item.id === open.id);
		lightboxIndex = Math.max(0, index);
		if (index >= 0) return;
		lightboxVisible = false;
		if (!takingOut.has(open.id) && get(galleryChannelStore)) toast($_('gallery.removed_meanwhile'));
	}
	let recentItems: GalleryItem[] = [];
	let loadedChannelId: string | null = null;

	let contentEl: HTMLElement | null = null;
	let uploadInputElement: HTMLInputElement | null = null;
	// What is on its way here goes on without this page, and any page of this gallery shows it.
	$: uploads = effectiveChannel ? $galleryUploads[effectiveChannel] : undefined;
	$: sending = uploads?.sending ?? null;
	$: missed = uploads?.missed ?? [];
	$: skipped = uploads?.skipped ?? [];
	$: isUploading = sending !== null;
	$: uploadNoticeText = uploads?.ended && uploads.ended.done > 0
		? $_(uploads.ended.done < uploads.ended.total ? 'gallery.uploaded_some' : uploads.ended.done === 1 ? 'gallery.uploaded_one' : 'gallery.uploaded_other', { values: { count: uploads.ended.done, total: uploads.ended.total } })
		: null;
	let stopShowingUploads = () => {};
	/** What is added next is a spoiler. Off again after it, like the choice for a message, and on again when it did not get in. */
	let uploadAsSpoiler = false;
	const missedCovers = (room: string | null) => !!room && !!get(galleryUploads)[room]?.missed.some((wish) => wish.spoiler);
	let hadMissedCovers = false;
	$: coversMissed = missed.some((wish) => wish.spoiler);
	$: if (coversMissed !== hadMissedCovers) {
		hadMissedCovers = coversMissed;
		if (coversMissed) uploadAsSpoiler = true;
	}
	let isDragOver = false;
	let dragDepth = 0;

	// Live creator names without refetching; the subscription is owned by this
	// mount and released on destroy.
	const stopUsers = users.subscribe(() => {
		refreshCreators();
	});
	const stopMembers = serverMembers.subscribe(() => {
		refreshCreators();
	});
	const stopAdded = onWorkAdded(added);

	function resetChannelState() {
		lightboxVisible = false;
		lightboxItems = [];
		menu = null;
		lightboxIndex = 0;
		searchQuery = '';
		activeTypeFilter = 'all';
		activeCreatorFilter = null;
		if (wanted?.room !== effectiveChannel) wanted = null;
		stopShowingUploads();
		stopShowingUploads = loadedChannelId ? showUploadsOf(loadedChannelId, () => !!contentEl?.getClientRects().length) : () => {};
		uploadAsSpoiler = missedCovers(loadedChannelId);
		rewording = null;
		isDragOver = false;
		dragDepth = 0;
	}

	// Single guarded load per channel — no duplicate initial loads.
	$: if (effectiveChannel && effectiveChannel !== loadedChannelId) {
		loadedChannelId = effectiveChannel;
		resetChannelState();
		void load(effectiveChannel);
	}
	async function load(room: string) {
		await loadGallery(room);
		await showWanted(true);
	}

	$: if (!effectiveChannel && loadedChannelId) {
		loadedChannelId = null;
		resetChannelState();
	}

	initObjectRefRegistry();

	$: if (allItems.length > 0 && effectiveChannel) {
		// Whoever uncovered a work reads its name in the list behind ^, and what they pick there still goes by number.
		for (const item of allItems) registerObjectRef(listedGalleryRef(item, effectiveChannel, coveredNow(item), coveredOutside(item)));
	}

	/** The works' one menu: under the three dots that opened it, or where the right-click was. */
	let menu: { id: string; from: string; opener: HTMLElement; x: number; y: number; under: MenuAnchor | null } | null = null;
	$: menuWork = menu ? allItems.find((item) => item.id === menu?.id) : undefined;
	$: if (menu && !menuWork) closeMenu();
	function closeMenu() {
		menu = null;
	}
	function openMenu(event: MouseEvent, item: GalleryItem, from: string) {
		const opener = event.currentTarget as HTMLElement;
		const { left, top, right, bottom } = opener.getBoundingClientRect();
		// The keyboard's menu key can come without a place of its own.
		const atPointer = event.type === 'contextmenu' && (event.clientX > 0 || event.clientY > 0);
		menu = { id: item.id, from, opener, x: event.clientX, y: event.clientY, under: atPointer ? null : { left, top, right, bottom } };
	}

	/** What a tab of its own shows: the file, if a browser can, or else Wabi with this work open. There a cover stays on. */
	$: tabAddress = (item: GalleryItem): string => {
		return showsInTab(item.attachmentUrl) && !coveredNow(item) ? plainUploadUrl(mediaUrl(item.attachmentUrl)) : buildShareLink(sharedGalleryRef(item, effectiveChannel, coveredOutside(item)));
	};

	/** The tile's menu starts with what a press on the tile does. */
	$: tileActions = (item: GalleryItem, strip: boolean): MenuEntry[] => [
		coveredNow(item)
			? { id: 'open', label: $_('gallery.uncover'), icon: 'eye', onSelect: () => uncover(item.id) }
			: { id: 'open', label: $_('common.open'), icon: 'expand', onSelect: () => openWork(item, strip ? recentItems : mainItems) },
		...workActions(item)
	];
	function openWork(item: GalleryItem, items: GalleryItem[]) {
		wanted = null;
		const place = items.findIndex((other) => other.id === item.id);
		// A newer work can have pushed it out of the strip while the menu was open.
		if (place < 0) openLightbox(0, [item]);
		else openLightbox(place, items);
	}

	/** What can be done with a work: the same list on its tile and in the viewer. */
	$: workActions = (item: GalleryItem): MenuEntry[] => {
		const ref = sharedGalleryRef(item, effectiveChannel, coveredOutside(item));
		return [
			...(hasTabs() ? [{ id: 'tab', label: $_('messages.viewer.open_new_tab'), icon: 'externalLink' as const, onSelect: () => openInTab(tabAddress(item)) }] : []),
			{ id: 'link', label: $_('gallery.copy_link'), icon: 'link', onSelect: () => copy(buildShareLink(ref), $_('image_viewer.link_copied')) },
			{ id: 'ref', label: $_('gallery.copy_ref'), icon: 'at', onSelect: () => copy(buildShareRefText(ref), $_('gallery.ref_copied')) },
			{ id: 'download', label: $_('context_menu.download'), icon: 'download', onSelect: () => downloadFile(plainUploadUrl(mediaUrl(item.attachmentUrl)), fileNameOf(item)) },
			{ id: 'share', label: $_('gallery.share'), icon: 'share', onSelect: () => openShareModal(ref) },
			...(mayReword(item) ? [{ id: 'words', label: $_('gallery.edit_words'), icon: 'pencil' as const, onSelect: () => { rewording = item; } }] : []),
			...(mayCover(item) ? [
				{ id: 'spoiler', label: $_(item.spoiler ? 'gallery.unmark_spoiler' : 'gallery.mark_spoiler'), icon: item.spoiler ? 'eye' as const : 'eyeOff' as const, onSelect: () => markSpoiler(item, !item.spoiler) },
				{ id: 'remove', label: $_('gallery.remove'), icon: 'trash' as const, danger: true, disabled: $galleryLeavingStore.has(item.id), onSelect: () => takeOut(item) }
			] : [])
		];
	};

	async function copy(text: string, said: string) {
		try {
			await copyToClipboard(text);
			toast(said);
		} catch {
			toast($_('image_viewer.copy_failed'), { tone: 'error' });
		}
	}

	/** Take a work out of the gallery for everybody, after a second press. */
	async function takeOut(item: GalleryItem) {
		if (takingOut.has(item.id)) return;
		takingOut.add(item.id);
		const strip = menu?.from.startsWith('recent-card') ?? false;
		const row = strip ? recentItems : mainItems;
		const place = row.findIndex((other) => other.id === item.id);
		const next = (row[place + 1] ?? row[place - 1])?.id;
		try {
			const gone = await removeWork(item, () => confirmAction({
				// What a spoiler shows stays covered here too.
				title: coveredNow(item) ? $_('gallery.remove_title_spoiler') : $_('gallery.remove_title', { values: { name: item.attachmentName } }),
				body: $_('gallery.remove_body'),
				confirm: $_('gallery.remove'),
				cancel: $_('common.cancel'),
				danger: true
			}));
			if (!gone) return;
			await tick();
			// The button that had the keyboard went with the work: go on at the one that stands there now.
			if (document.activeElement !== document.body) return;
			const tiles = [...(contentEl?.querySelectorAll<HTMLElement>('.work__open') ?? [])].filter((tile) => tile.dataset.work === next);
			((strip ? tiles.at(0) : tiles.at(-1)) ?? contentEl?.querySelector('button'))?.focus({ preventScroll: true });
		} catch (cause) {
			console.error('[gallery] a work was not removed', cause);
			const refused = cause instanceof MediaAlbumApiError && cause.status === 403;
			toast($_(refused ? 'gallery.remove_refused' : 'gallery.remove_failed'), { tone: 'error' });
		} finally {
			takingOut.delete(item.id);
		}
	}

	$: roomCovered = $channels.find((channel) => channel.id === effectiveChannel)?.forceSpoiler === true;
	$: coveredNow = (item: GalleryItem) => $isCovered(item.id, item.spoiler, roomCovered);
	/** For a link or a card somewhere else. Who uncovered it did that for themselves. */
	$: coveredOutside = (item: GalleryItem) => coveredNow(item) || $isCoveredForAll(item.spoiler, roomCovered);

	/** Nobody rewrites somebody else's words, staff included. An old entry names no adder: then it is whoever uploaded the file. */
	$: mayReword = (item: GalleryItem) => !!$currentUser?.dbUserId && (item.addedBy ?? item.uploadedBy) === $currentUser.dbUserId;
	/** The work whose title and caption are being changed. */
	let rewording: GalleryItem | null = null;
	async function saveWords(item: GalleryItem, title: string, caption: string) {
		if (await setWords(item, { name: nameForTitle(item, title), caption: caption || null })) toast($_('gallery.words_saved'));
	}

	/** Who may take a work out may cover it. */
	$: mayCover = (item: GalleryItem) =>
		mayOfferItemRemoval(item, item.albumOwner, $currentUser?.dbUserId ?? null, $currentUser?.highestRole, item.creator?.highestRole);
	/** The server takes no files from visitors without an account. */
	$: mayAdd = !isGuestAccount($currentUser);
	async function markSpoiler(item: GalleryItem, spoiler: boolean) {
		try {
			await setSpoiler(item, spoiler);
			if (spoiler) coverAgain(item.id);
		} catch (cause) {
			console.error('[gallery] the spoiler mark was not changed', cause);
			toast($_('gallery.spoiler_failed'), { tone: 'error' });
		}
	}

	// Filters apply to the FULL list first; the recent/older split below only
	// sections the already-filtered matches. The uploader filter uses the
	// stable uploadedBy id so offline uploaders stay filterable.
	$: filteredItems = filterGalleryItems(allItems, {
		query: searchQuery,
		type: activeTypeFilter,
		uploaderId: activeCreatorFilter?.dbUserId ?? null,
	});

	$: recentItems = splitGallerySections(filteredItems, GALLERY_RECENT_COUNT).recent;
	// The strip is a shortcut to the newest works; when it would show every work there is, it only
	// repeats the list under it.
	$: showRecent = !activeCreatorFilter && filteredItems.length > GALLERY_RECENT_COUNT;
	$: mainItems = orderGalleryByUploader(filteredItems);
	$: groups = groupByUploader(mainItems);

	type WorkGroup = { uploaderId: number; name: string; works: { item: GalleryItem; index: number }[] };
	/** Runs of one person's works; `index` is the place in `items`, which the viewer steps through. */
	function groupByUploader(items: GalleryItem[]): WorkGroup[] {
		const out: WorkGroup[] = [];
		items.forEach((item, index) => {
			let group = out.at(-1);
			if (!group || group.uploaderId !== item.uploadedBy) out.push((group = { uploaderId: item.uploadedBy, name: item.creator?.username || $_('gallery.unavailable_uploader'), works: [] }));
			group.works.push({ item, index });
		});
		return out;
	}
	const worksLabel = (count: number) => $_(count === 1 ? 'gallery.work_one' : 'gallery.work_other', { values: { count } });

	/**
	 * Works are shown whole, in rows of one height, so each needs its shape. It is known once the
	 * picture arrives; until then a common photo shape holds the place.
	 */
	let shapes: Record<string, number> = {};
	function noteShape(id: string, width: number, height: number) {
		if (!width || !height) return;
		// Very long strips and scrolls are held to a shape that still leaves room for the next one.
		shapes[id] = Math.min(2.6, Math.max(0.5, width / height));
	}
	const shapeOf = (item: GalleryItem, known: Record<string, number>) => known[item.id] ?? (kindOf(item) === 'document' ? 0.8 : kindOf(item) === 'model' ? 1 : 1.4);
	const kindOf = (item: GalleryItem) => guessGalleryMediaKind(item.attachmentMime, item.attachmentName);
	const creatorOf = (item: GalleryItem): GalleryCreator | null => item.creator?.dbUserId ? {
		dbUserId: item.creator.dbUserId,
		username: item.creator.username,
		profilePicture: item.creator.profilePicture,
		color: item.creator.color || item.creator.roleColor,
		workCount: allCreators.find((c) => c.dbUserId === item.creator?.dbUserId)?.workCount || 0,
		latestUpload: item.uploadedAt
	} : null;
	$: viewState = galleryViewState(allItems.length, filteredItems.length);
	$: filtersActive =
		searchQuery.trim() !== '' || activeTypeFilter !== 'all' || activeCreatorFilter !== null;

	function clearFilters() {
		searchQuery = '';
		activeTypeFilter = 'all';
		activeCreatorFilter = null;
	}

	$: creatorHeader = activeCreatorFilter
		? allCreators.find((c) => c.dbUserId === activeCreatorFilter.dbUserId) || null
		: null;

	/** The work a link or a preview asked for. Each request opens it once, and not at all once the person opened another. */
	let wanted: { room: string; id: string } | null = null;
	$: if (preview && previewWorkId && effectiveChannel) wanted = { room: effectiveChannel, id: previewWorkId };
	$: if (!preview) takeLink($pendingNav, effectiveChannel);
	/** Taken at once, whether the list is here or not: as long as it waits, a Project keeps going back to this tab. */
	function takeLink(link: NavRef | null, room: string | null) {
		// To the gallery itself: a Project has opened this tab for it, and that was all.
		if (room && link?.kind === 'gallery') takePendingNav('gallery', room);
		if (!room || link?.kind !== 'gallery_work' || (link.channelId && link.channelId !== room)) return;
		takePendingNav('gallery_work', room);
		wanted = { room, id: link.workId };
		void showWanted(false);
	}
	/** `fresh`: the list was read just now. An older one may lack a work that was added since. */
	async function showWanted(fresh: boolean) {
		const asked = wanted;
		const waiting = () => wanted === asked && asked?.room === loadedChannelId && !get(galleryLoadingStore);
		if (!asked || !waiting()) return;
		const listed = () => get(galleryItemsStore).some((item) => item.id === asked.id);
		// Opened inside the pass that brings the works, the viewer would come up without any of them.
		await tick();
		let whole = !get(galleryErrorStore) && !get(galleryWarningStore);
		if (!listed() && fresh && !whole) return; // The page says what did not load, and its Retry comes back here.
		if (!listed() && !fresh) whole = (await look(asked.room)) === 'all';
		let home: string | null = null;
		if (!listed() && whole && !preview && waiting()) {
			// An old link can name the room somebody came from, and not the one the work is in.
			home = await findWorkRoom(asked.id).catch(() => { whole = false; return null; });
		}
		if (!waiting()) return;
		wanted = null;
		const works = get(galleryItemsStore);
		const place = works.findIndex((item) => item.id === asked.id);
		if (place >= 0) await openWanted(place, works);
		else if (home && home !== asked.room && $channels.some((channel) => channel.id === home)) void navigateToRef({ kind: 'gallery_work', channelId: home, workId: asked.id });
		else toast($_(whole ? 'gallery.link_gone' : 'messages.jump.work_failed'), { tone: whole ? 'info' : 'error' });
	}
	/** What a link names opens, but a spoiler is uncovered by hand. A document has no cover once it is open: its tile keeps it. */
	async function openWanted(place: number, works: GalleryItem[]) {
		const item = works[place];
		if (!coveredNow(item) || (kindOf(item) !== 'document' && kindOf(item) !== 'model')) return openLightbox(place, works);
		clearFilters();
		await tick();
		const tile = [...(contentEl?.querySelectorAll<HTMLElement>('.gallery-card') ?? [])].find((card) => card.dataset.work === item.id);
		tile?.scrollIntoView({ block: 'center' });
		tile?.focus({ preventScroll: true });
	}

	let observer: IntersectionObserver | null = null;
	const videoState = new Map<string, { el: HTMLVideoElement; hovered: boolean; inView: boolean }>();

	function setupIntersectionObserver() {
		if (typeof window === 'undefined') return;
		observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const id = (entry.target as HTMLElement).dataset.itemId;
					if (!id) continue;
					const state = videoState.get(id);
					if (!state) continue;
					state.inView = entry.isIntersecting && entry.intersectionRatio > 0.3;
					applyVideoState(state);
				}
			},
			{ threshold: [0.3] }
		);
	}

	setupIntersectionObserver();

	function applyVideoState(state: { el: HTMLVideoElement; hovered: boolean; inView: boolean }) {
		if (state.hovered || state.inView) {
			state.el.play().catch(() => {});
		} else {
			state.el.pause();
		}
	}

	function registerVideo(id: string, el: HTMLVideoElement) {
		const existing = videoState.get(id);
		const state = existing || { el, hovered: false, inView: false };
		state.el = el;
		videoState.set(id, state);
		if (observer) observer.observe(el);
	}

	function unregisterVideo(id: string) {
		const state = videoState.get(id);
		if (state && observer) observer.unobserve(state.el);
		videoState.delete(id);
	}

	function videoRef(el: HTMLVideoElement, id: string) {
		registerVideo(id, el);
		return { destroy() { unregisterVideo(id); } };
	}

	function setVideoHover(id: string, hovered: boolean) {
		const state = videoState.get(id);
		if (!state) return;
		state.hovered = hovered;
		applyVideoState(state);
	}

	function toggleCreatorFilter(creator: GalleryCreator) {
		if (activeCreatorFilter?.dbUserId === creator.dbUserId) {
			activeCreatorFilter = null;
		} else {
			activeCreatorFilter = creator;
		}
	}

	function clearCreatorFilter() {
		activeCreatorFilter = null;
	}

	$: typeOptions = [
		{ value: 'all' as const, label: $_('gallery.filter_all') },
		{ value: 'image' as const, label: $_('gallery.filter_images') },
		{ value: 'video' as const, label: $_('gallery.filter_video') },
		...(allItems.some((item) => kindOf(item) === 'document') ? [{ value: 'document' as const, label: $_('gallery.filter_documents') }] : []),
		...(allItems.some((item) => kindOf(item) === 'model') ? [{ value: 'model' as const, label: '3D' }] : [])
	] satisfies { value: GalleryMediaTypeFilter; label: string }[];

	/** The first press uncovers a spoiler, the next one opens it. */
	function pressWork(index: number, items: GalleryItem[]) {
		wanted = null;
		if (coveredNow(items[index])) uncover(items[index].id);
		else openLightbox(index, items);
	}

	/** The tile is a link: with the wheel, or with Ctrl, Cmd or Shift, the browser opens it in a tab or a window of its own. */
	function followTile(event: MouseEvent, index: number, items: GalleryItem[]) {
		if (event.button > 1) return; // The right button has its menu.
		const aside = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
		if (aside && hasTabs()) {
			// Its signed link is still on the way: the browser would open an empty page.
			if (!isWaiting((event.currentTarget as HTMLAnchorElement).getAttribute('href') ?? '')) return;
			event.preventDefault();
			void openInTab(tabAddress(items[index]));
			return;
		}
		event.preventDefault();
		pressWork(index, items);
	}

	/** Photos and video open in the lightbox; models and documents hand off to the viewer that owns them. */
	function openLightbox(index: number, items: GalleryItem[]) {
		const picked = items[index];
		const kind = picked ? guessGalleryMediaKind(picked.attachmentMime, picked.attachmentName) : 'image';
		// Relative /uploads paths must resolve against the Wabi server, not the page origin (desktop shell, multi-server).
		const resolvedUrl = picked ? plainUploadUrl(mediaUrl(picked.attachmentUrl)) : '';
		if (picked && kind === 'model') {
			// The model viewer reads the name like an address, and would stop at these.
			const fileName = picked.attachmentName.replace(/[?#]/g, ' ');
			try { openModelAssetAt({ src: resolvedUrl, fileName, source: 'chat' }, { kind: 'workspace' }); } catch { /* the viewer reports its own errors */ }
			return;
		}
		if (picked && kind === 'document') {
			if (/\.(md|txt)$/i.test(picked.attachmentName)) {
				void fetchUpload(resolvedUrl).then((response) => response.text()).then((text) => openReaderDocument(picked.attachmentName, text, /\.md$/i.test(picked.attachmentName) ? 'markdown' : 'text', 'generated')).catch(() => window.open(resolvedUrl, '_blank', 'noopener'));
			} else if (isBookFile(picked.attachmentName)) {
				void openUploadedBook(picked.attachmentName, resolvedUrl);
			} else {
				void openInTab(resolvedUrl);
			}
			return;
		}
		// The next one is one that opens here as well.
		lightboxItems = items.filter((item) => kindOf(item) !== 'document' && kindOf(item) !== 'model');
		lightboxIndex = Math.max(0, picked ? lightboxItems.indexOf(picked) : 0);
		lightboxVisible = true;
	}

	function closeLightbox() {
		lightboxVisible = false;
	}

	function handleLightboxFilterByCreator(creator: GalleryCreator) {
		toggleCreatorFilter(creator);
	}

	function triggerUploadPicker() {
		uploadInputElement?.click();
	}

	async function handleUploadInputChange(event: Event) {
		const input = event.target as HTMLInputElement;
		const files = input.files ? Array.from(input.files) : [];
		input.value = '';
		if (files.length === 0) return;
		uploadFiles(files);
	}

	function handleDragEnter(event: DragEvent) {
		event.preventDefault();
		if (isOwnDrag(event)) return;
		dragDepth++;
		isDragOver = mayAdd;
	}

	function handleDragOver(event: DragEvent) {
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = isOwnDrag(event) ? 'none' : 'copy';
	}

	function handleDragLeave(event: DragEvent) {
		event.preventDefault();
		if (isOwnDrag(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragOver = false;
	}

	async function handleDrop(event: DragEvent) {
		event.preventDefault();
		dragDepth = 0;
		isDragOver = false;
		if (isOwnDrag(event)) return;
		const files = Array.from(event.dataTransfer?.files || []);
		if (files.length === 0) return;
		uploadFiles(files);
	}

	/** Whoever opens a gallery in the middle is in that one, not in the one they pressed before in the panel beside it. */
	async function opened(room: typeof effectiveChannel) {
		await tick();
		const here = galleryAround(contentEl);
		if (room && !preview && here?.closest('.main-content') && !here.closest('.right-panel, .right-panel-zone')) pressedIn = here;
	}
	$: void opened(effectiveChannel);

	/** Paste images or files from the clipboard into the open gallery (not while typing in a field). */
	function handlePaste(event: ClipboardEvent) {
		// Somebody else took it (the whiteboard over this gallery), or this gallery is not on the screen.
		if (event.defaultPrevented || !contentEl?.getClientRects().length) return;
		const target = event.target;
		if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable]'))) return;
		// Under a window that lies on top (another gallery's preview, an open picture) nobody would see what they add here.
		const onTop = [...document.querySelectorAll('[aria-modal="true"]')].filter((dialog) => dialog.getClientRects().length > 0).at(-1);
		if (onTop && !onTop.contains(contentEl)) return;
		// With two galleries side by side it goes into the one somebody is in, or was in last.
		const inside = galleryAround(target) ?? galleryAround(document.activeElement) ?? (pressedIn?.getClientRects().length ? pressedIn : null);
		if (!onTop && inside && !inside.contains(contentEl)) return;
		const files = Array.from(event.clipboardData?.files || []);
		if (files.length === 0) return;
		event.preventDefault();
		uploadFiles(files.map(namePastedFile));
	}

	/** A pasted screenshot arrives as "image.png" every time; give each one its own name. */
	function namePastedFile(file: File, index: number): File {
		if (file.name && !/^image\.[a-z0-9]+$/i.test(file.name)) return file;
		const extension = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
		const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
		return new File([file], `pasted-${stamp}${index ? `-${index + 1}` : ''}.${extension}`, { type: file.type });
	}

	function upload(wishes: Wish[]) {
		const room = effectiveChannel;
		if (!room || wishes.length === 0) return;
		if (!mayAdd) {
			toast($_('gallery.not_uploaded_refused'), { tone: 'error' });
			return;
		}
		addToGallery(room, $channels.find((channel) => channel.id === room)?.name, wishes);
	}
	function uploadFiles(files: File[]) {
		const spoiler = uploadAsSpoiler;
		upload(files.map((file) => ({ file, spoiler })));
		if (files.some(isGalleryFile)) uploadAsSpoiler = false;
	}
	function retryMissed() {
		// Each goes with the cover it was meant to have.
		if (coversMissed) uploadAsSpoiler = false;
		upload(missed);
	}

	// What others add appears by itself; the filters, the search and an open picture stay.
	let live: RoomWatch | undefined;
	let lookedAt = Date.now();
	onMount(() => {
		live = watchRoom({
			kind: 'gallery',
			channelId: () => effectiveChannel,
			// Every file of an upload is a change as well. Its works are here already, so one look a minute is enough for those of others.
			busy: () => (isUploading && Date.now() - lookedAt < 60_000) || get(galleryLoadingStore),
			look: async () => { lookedAt = Date.now(); return !effectiveChannel || refresh(effectiveChannel); }
		});
		return () => live?.stop();
	});
	$: if (!isUploading && !isLoading) live?.settled();

	onDestroy(() => {
		stopShowingUploads();
		stopAdded();
		wanted = null;
		stopUsers();
		stopMembers();
		for (const state of videoState.values()) {
			try {
				state.el.pause();
			} catch {
				// ignore teardown races
			}
		}
		videoState.clear();
		if (observer) observer.disconnect();
		galleryWorkspace.dispose();
	});
</script>

<svelte:window on:paste={handlePaste} on:pointerdown|capture={(event) => { pressedIn = galleryAround(event.target) ?? pressedIn; }} />

{#snippet cover(item: GalleryItem, covered: boolean)}
	{@const kind = kindOf(item)}
	{#if kind === 'video' && covered}
		<!-- Its first moment, and never playing under the cover. -->
		<video src={shownUrl(item.attachmentUrl)} muted preload="metadata" playsinline on:loadedmetadata={(event) => noteShape(item.id, event.currentTarget.videoWidth, event.currentTarget.videoHeight)}><track kind="captions" /></video>
	{:else if kind === 'video'}
		<video
			src={shownUrl(item.attachmentUrl)}
			muted
			preload="metadata"
			playsinline
			loop
			data-item-id={item.id}
			use:videoRef={item.id}
			on:loadedmetadata={(event) => noteShape(item.id, event.currentTarget.videoWidth, event.currentTarget.videoHeight)}
			on:mouseenter={() => setVideoHover(item.id, true)}
			on:mouseleave={() => setVideoHover(item.id, false)}
		><track kind="captions" /></video>
		<span class="work__kind"><Icon name="play" size={14} /></span>
	{:else if covered && (kind === 'document' || kind === 'model')}
		<!-- Its name is all there is to see of it, so there is nothing to blur. -->
		<span class="sheet"></span>
	{:else if kind === 'document' || kind === 'model'}
		<span class="sheet" class:sheet--model={kind === 'model'}>
			<span class="sheet__type"><Icon name={kind === 'model' ? 'box' : 'file'} size={16} />{(item.attachmentName.split('.').pop() || '').toUpperCase()}</span>
			<strong>{item.attachmentName.replace(/\.[^.]+$/, '')}</strong>
			<span class="sheet__opens">{$_(kind === 'model' ? 'gallery.opens_model' : 'gallery.opens_document')}</span>
		</span>
	{:else}
		<img src={shownUrl(listedPicture(item.attachmentUrl, item))} alt={covered ? '' : item.attachmentName} loading="lazy" decoding="async" on:load={(event) => { const image = event.currentTarget; if (image instanceof HTMLImageElement) noteShape(item.id, image.naturalWidth, image.naturalHeight); }} />
	{/if}
{/snippet}

{#snippet work(item: GalleryItem, index: number, items: GalleryItem[], hook: string, named: boolean)}
	{@const creator = named ? creatorOf(item) : null}
	{@const covered = coveredNow(item)}
	{@const going = $galleryLeavingStore.has(item.id)}
	{@const dots = `${hook} ${item.id}`}
	<li class="work" class:work--leaving={going} aria-busy={going || undefined} style="--shape: {shapeOf(item, shapes)}">
		<a
			class="work__open {hook}"
			href={shownUrl(tabAddress(item))}
			data-sveltekit-preload-data="off"
			data-work={item.id}
			aria-label={covered ? $_('gallery.show_spoiler') : $_('gallery.open_work', { values: { name: item.attachmentName } })}
			title={covered ? $_('gallery.show_spoiler') : undefined}
			on:click={(event) => followTile(event, index, items)}
			on:auxclick={(event) => followTile(event, index, items)}
			on:keydown={(event) => { if (event.key === ' ') { event.preventDefault(); if (!event.repeat) pressWork(index, items); } }}
			on:contextmenu|preventDefault|stopPropagation={(event) => openMenu(event, item, `${dots} right-click`)}
		><SpoilerCover on={covered}>{@render cover(item, covered)}</SpoilerCover></a>
		<div class="work__line">
			{#if creator}
				<button type="button" class="work__by" on:click={() => toggleCreatorFilter(creator)}>{creator.username}</button>
			{:else if covered}
				<span class="work__name">{$_('gallery.spoiler')}</span>
			{:else}
				<span class="work__name" title={item.attachmentName}>{labelOf(item)}</span>
			{/if}
			<time>{formatGalleryTime(item.uploadedAt, $dateLocale)}</time>
			<button
				type="button"
				class="w-ibtn work__more"
				aria-haspopup="menu"
				aria-expanded={menu?.from === dots}
				aria-label={$_('gallery.work_actions', { values: { name: covered ? $_('gallery.spoiler') : item.attachmentName } })}
				title={$_('messages.viewer.more_actions')}
				on:click={(event) => openMenu(event, item, dots)}
			><Icon name="more" /></button>
		</div>
	</li>
{/snippet}

{#snippet face(person: GalleryCreator, large = false)}
	<span class="stamp" class:stamp--lg={large} style={$inkFor(person.color)} aria-hidden="true">{#if person.profilePicture}<ProfileMedia src={mediaUrl(person.profilePicture)} decorative />{:else}{getCreatorInitial(person.username)}{/if}</span>
{/snippet}

{#snippet spoilerChoice()}
	<label class="gallery-hide" title={$_('gallery.upload_spoiler_hint')}><Switch bind:checked={uploadAsSpoiler} label={$_('gallery.upload_spoiler')} /><span>{$_('gallery.upload_spoiler')}</span></label>
{/snippet}

{#snippet addFirst()}
	<button type="button" class="w-btn w-btn--primary" disabled={!effectiveChannel} on:click={triggerUploadPicker}>{$_('gallery.upload')}</button>{@render spoilerChoice()}
{/snippet}

<div
	class="gallery-channel"
	role="group"
	on:dragstart={markOwnDrag}
	on:dragenter={handleDragEnter}
	on:dragover={handleDragOver}
	on:dragleave={handleDragLeave}
	on:drop={handleDrop}
>
	<LoadLine active={isLoading || isUploading} label={$_('gallery.loading')} class="gallery-load" />
	<input
		class="sr-only"
		type="file"
		accept="image/*,video/*,application/pdf,.pdf,.md,.txt,.glb,.gltf,.obj,.stl"
		multiple
		tabindex="-1"
		aria-hidden="true"
		bind:this={uploadInputElement}
		on:change={handleUploadInputChange}
	/>
	<!-- An empty gallery has nothing to search or filter, and its own Upload button. -->
	{#if isLoading || error || viewState !== 'empty'}
	<div class="gallery-tools">
		<label class="w-field w-field--chrome gallery-search"><Icon name="search" /><input type="search" placeholder={$_('gallery.search_placeholder')} aria-label={$_('gallery.search_placeholder')} bind:value={searchQuery} /></label>
		<Segmented mode="pressed" label={$_('gallery.filter_label')} options={typeOptions} bind:value={activeTypeFilter} />
		{#if allCreators.length > 1}
			<div class="gallery-people">
				{#each allCreators as creator (creator.dbUserId)}
					<button type="button" class="creator-chip" aria-pressed={activeCreatorFilter?.dbUserId === creator.dbUserId} title={creator.username} on:click={() => toggleCreatorFilter(creator)}>
						{@render face(creator)}{creator.username}
					</button>
				{/each}
			</div>
		{/if}
		{#if mayAdd}
			<div class="gallery-add">
				{@render spoilerChoice()}
				<button type="button" class="w-btn w-btn--primary gallery-upload" disabled={!effectiveChannel} on:click={triggerUploadPicker}><Icon name="upload" size={16} />{$_('gallery.upload')}</button>
			</div>
		{/if}
	</div>
	{/if}

	<!-- Above the works and not among them: whoever scrolled down must see it too. -->
	{#if sending || missed.length > 0 || skipped.length > 0}
		<div class="gallery-told">
			{#if sending}<p class="gallery-uploaded gallery-sending"><Icon name="upload" size={16} /><span>{$_(sending.total === 1 ? 'gallery.sending_one' : 'gallery.sending', { values: { count: sending.done, total: sending.total } })}</span><button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-busy={sending.stopping} disabled={sending.stopping} on:click={() => effectiveChannel && stopUploads(effectiveChannel)}>{$_('gallery.stop_upload')}</button></p>{/if}
			{#if missed.length > 0}
				<Notice class="gallery-missed" title={$_('gallery.not_uploaded')} onretry={uploads?.refused ? undefined : retryMissed} retryLabel={$_('common.retry')} ondismiss={() => effectiveChannel && dismissUploads(effectiveChannel, 'missed')} dismissLabel={$_('common.close')}>
					<span class="gallery-files">{missed.map(({ file }) => file.name).join(', ')}</span>
					{$_(uploads?.refused ? 'gallery.not_uploaded_refused' : 'gallery.not_uploaded_text')}
				</Notice>
			{/if}
			{#if skipped.length > 0}
				<Notice class="gallery-skipped" tone="warn" title={$_('gallery.not_added')} ondismiss={() => effectiveChannel && dismissUploads(effectiveChannel, 'skipped')} dismissLabel={$_('common.close')}>
					<span class="gallery-files">{skipped.join(', ')}</span>
					{$_('gallery.not_added_text')}
				</Notice>
			{/if}
		</div>
	{/if}

	<div class="gallery-content" bind:this={contentEl}>
		{#if uploadNoticeText}<p class="gallery-uploaded" role="status"><Icon name="check" size={16} />{uploadNoticeText}</p>{/if}
		{#if warning}<Notice class="gallery-warning" tone="warn" title={$_('gallery.partly_loaded')} error={warning} onretry={() => effectiveChannel && void load(effectiveChannel)} retryLabel={$_('common.retry')} />{/if}

		{#if isLoading}
			<div class="gallery-loading works" aria-hidden="true">
				{#each [1.4, 0.8, 1.5, 1, 1.4, 0.7, 1.6, 1.2] as shape}<span class="work w-skel" style="--shape: {shape}"></span>{/each}
			</div>
		{:else if error}
			<Notice class="gallery-error" title={$_('gallery.not_loaded')} {error} onretry={() => effectiveChannel && void load(effectiveChannel)} retryLabel={$_('common.retry')} />
		{:else if viewState === 'empty'}
			<EmptyState icon="image" title={$_('gallery.empty_title')} text={mayAdd ? $_('gallery.empty_text') : undefined} actions={mayAdd ? addFirst : undefined} />
		{:else}
			{#if activeCreatorFilter && creatorHeader}
				<header class="gallery-person">
					{#if creatorHeader.bannerUrl}<img class="gallery-person__banner" src={shownUrl(creatorHeader.bannerUrl)} alt="" />{/if}
					{@render face(creatorHeader, true)}
					<div><h2>{creatorHeader.username}</h2><p>{worksLabel(creatorHeader.workCount)}</p></div>
					<button type="button" class="w-btn" on:click={clearCreatorFilter}>{$_('gallery.show_all')}</button>
				</header>
			{/if}

			{#if showRecent}
				<section class="gallery-recent" aria-labelledby="gallery-recent-title">
					<h2 class="w-kicker" id="gallery-recent-title">{$_('gallery.recently_uploaded')}</h2>
					<ul class="strip">
						{#each recentItems as item, index (item.id)}{@render work(item, index, recentItems, 'recent-card', true)}{/each}
					</ul>
				</section>
			{/if}

			{#if filteredItems.length > 0}
				{#each groups as group (group.uploaderId)}
					<section class="gallery-group">
						{#if !activeCreatorFilter && (groups.length > 1 || group.works[0].item.creator)}<h3 class="uploader-heading">{group.name} <small>{worksLabel(group.works.length)}</small></h3>{/if}
						<ul class="works">
							{#each group.works as entry (entry.item.id)}{@render work(entry.item, entry.index, mainItems, 'gallery-card', false)}{/each}
						</ul>
					</section>
				{/each}
			{:else}
				<EmptyState icon="search" title={$_('gallery.no_match_title')} text={$_('gallery.no_match_text')}>
					{#snippet actions()}<button type="button" class="w-btn" on:click={clearFilters}>{$_('gallery.clear_filters')}</button>{/snippet}
				</EmptyState>
			{/if}
		{/if}
	</div>

	{#if isDragOver}<div class="gallery-drop" aria-hidden="true"><span><Icon name="upload" size={20} />{$_('gallery_drop_hint')}</span></div>{/if}

	<ContextMenu
		open={!!menuWork}
		x={menu?.x ?? 0}
		y={menu?.y ?? 0}
		anchor={menu?.under ?? null}
		align="end"
		items={menuWork && menu ? tileActions(menuWork, menu.from.startsWith('recent-card')) : []}
		ariaLabel={$_('messages.viewer.more_actions')}
		headerLabel={menuWork ? (coveredNow(menuWork) ? $_('gallery.spoiler') : menuWork.attachmentName) : null}
		returnFocus={menu?.opener ?? null}
		onClose={closeMenu}
	/>

	{#if rewording}
		{@const item = rewording}
		<GalleryWorkWords title={titleOf(item)} caption={item.caption ?? ''} save={(title, caption) => saveWords(item, title, caption)} onclose={() => (rewording = null)} />
	{/if}

	<GalleryLightbox
		bind:visible={lightboxVisible}
		items={lightboxItems}
		bind:currentIndex={lightboxIndex}
		creators={allCreators}
		channelId={effectiveChannel}
		workId={lightboxItems[lightboxIndex]?.id || null}
		onFilterByCreator={handleLightboxFilterByCreator}
		covered={coveredNow}
		{coveredOutside}
		{workActions}
		leaving={$galleryLeavingStore}
	/>
</div>

<style>
	.gallery-channel { position: relative; display: flex; flex: 1; flex-direction: column; box-sizing: border-box; width: 100%; height: 100%; min-width: 0; min-height: 0; background: var(--w-bg); color: var(--w-text); }
	.gallery-channel > :global(.gallery-load) { position: absolute; z-index: 1; inset: 0 0 auto; }

	.gallery-tools { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; box-sizing: border-box; min-height: 52px; padding: 10px var(--w-gutter); }
	.gallery-search { flex: 0 1 220px; }
	/* The people take a line of their own under the tools, so Upload never leaves the first one. */
	.gallery-people { order: 1; display: flex; flex: 1 0 100%; margin-inline-start: -6px; gap: 2px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
	.gallery-people::-webkit-scrollbar { display: none; }
	.gallery-add { display: flex; align-items: center; gap: 12px; margin-inline-start: auto; }
	.gallery-hide { display: inline-flex; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-label); cursor: pointer; }
	.creator-chip { display: inline-flex; flex: none; align-items: center; gap: 8px; height: 32px; padding: 0 10px 0 6px; border: 0; border-radius: var(--radius-md); background: none; color: var(--w-mute); font: var(--w-t-label); cursor: pointer; }
	.creator-chip:is(:hover, [aria-pressed='true']) { background: var(--w-raise); color: var(--w-text); }
	.creator-chip:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.stamp { display: grid; flex: none; place-items: center; width: 20px; height: 20px; overflow: hidden; border-radius: var(--w-avr); background: var(--disc, var(--w-raise)); color: var(--on, var(--w-text)); font: 600 calc(10px * var(--w-fs)) / 1 var(--w-serif); }
	.stamp--lg { width: 40px; height: 40px; font-size: calc(17px * var(--w-fs)); }
	.stamp > :global(:is(img, canvas)) { width: 100%; height: 100%; object-fit: cover; }

	.gallery-content { flex: 1; min-height: 0; overflow-y: auto; padding: 8px var(--w-gutter) 40px; }
	.gallery-content > :global(.w-notice) { margin-bottom: 16px; }
	.gallery-told { flex: none; display: grid; gap: 8px; padding: 10px var(--w-gutter) 8px; }
	.gallery-tools + .gallery-told { padding-top: 0; }
	.gallery-uploaded { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; color: var(--w-mute); font: var(--w-t-small); }
	.gallery-uploaded > :global(svg) { flex: none; color: var(--w-ok); }
	.gallery-sending { margin: 0; }
	.gallery-sending > span { min-width: 0; }
	.gallery-sending > button { flex: none; margin-inline-start: auto; }
	.gallery-sending > :global(svg) { color: inherit; }
	/* Every name, also of a whole folder, without pushing the works off the page. */
	.gallery-files { display: block; max-height: 6em; margin-bottom: 4px; overflow-y: auto; color: var(--w-text); overflow-wrap: anywhere; }

	.gallery-person { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 20px; padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
	.gallery-person__banner { flex: 1 0 100%; width: 100%; height: 140px; border-radius: var(--radius-md); object-fit: cover; }
	.gallery-person h2 { margin: 0; font: var(--w-t-title); }
	.gallery-person p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.gallery-person button { margin-inline-start: auto; }

	.gallery-recent { margin-bottom: 28px; padding-bottom: 20px; border-bottom: var(--w-bw) solid var(--w-line); }
	.gallery-recent h2 { margin: 0 0 12px; }
	.gallery-group + .gallery-group { margin-top: 32px; }
	.uploader-heading { display: flex; align-items: baseline; gap: 10px; margin: 0 0 12px; font: var(--w-t-heading); }
	.uploader-heading small { color: var(--w-faint); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }

	/* Works hang whole, in rows of one height: a work's width follows its shape. */
	.works, .strip { --row: 230px; display: flex; gap: 16px 12px; margin: 0; padding: 0; list-style: none; }
	.works { flex-wrap: wrap; }
	/* Takes up what the last row leaves, so its works keep their size. */
	.works::after { content: ''; flex: 1000 1 0; }
	.work { flex: var(--shape) 1 calc(var(--shape) * var(--row)); min-width: 0; max-width: 100%; container-type: inline-size; }
	.work--leaving { opacity: 0.45; }
	span.work { aspect-ratio: var(--shape); height: auto; border-radius: var(--radius-sm); }
	.strip { overflow-x: auto; padding-bottom: 8px; scroll-snap-type: x proximity; }
	.strip .work { flex: none; width: calc(var(--shape) * 180px); scroll-snap-align: start; }

	.work__open { position: relative; display: block; width: 100%; margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-sm); background: var(--w-sink); aspect-ratio: var(--shape); color: inherit; text-decoration: none; cursor: pointer; }
	.work__open :is(img, video) { display: block; width: 100%; height: 100%; object-fit: cover; }
	.work__open::after { content: ''; position: absolute; inset: 0; border: var(--w-bw) solid var(--w-line); border-radius: inherit; pointer-events: none; transition: border-color var(--w-dur-1) var(--w-ease); }
	.work__open:hover::after { border-color: var(--w-text); }
	.work__open:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.work__kind { position: absolute; inset-block-end: 8px; inset-inline-start: 8px; display: grid; place-items: center; width: 24px; height: 24px; border-radius: var(--radius-sm); background: var(--w-bg); color: var(--w-text); }
	.work__line { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 6px; color: var(--w-mute); font: var(--w-t-small); }
	/* Taller than its line, it reaches into the gaps above and below: the rows keep their height. */
	.work__more { margin: -7px -4px -7px -4px; }
	.work__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.work__by { min-width: 0; margin: 0; padding: 0; overflow: hidden; border: 0; background: none; color: inherit; font: inherit; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
	.work__by:hover { color: var(--w-text); text-decoration: underline; text-underline-offset: 3px; }
	.work__by:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	@media (pointer: coarse) {
		.creator-chip { height: 44px; }
		.gallery-hide { min-height: 44px; }
		.gallery-sending > button { min-width: 44px; }
		.gallery-channel :global(.w-seg > button) { min-width: 44px; }
		/* Room for what a finger can press under the picture, or the strip scrolls up and down as well. */
		.strip { padding-bottom: 14px; }
		.work__more { margin: -13px -8px; }
		.work__by { min-width: 44px; margin-block: -14px; padding-block: 14px; text-align: start; }
	}
	.work__line time { flex: none; margin-inline-start: auto; color: var(--w-faint); font: var(--w-t-micro); font-variant-numeric: tabular-nums; white-space: nowrap; }
	/* Under a narrow work there is room for its name and the dots; the viewer says when it came. */
	@container (max-width: 150px) {
		.work__line { justify-content: space-between; }
		.work__line time { display: none; }
	}

	/* A document or a model has no picture: its cover is a plain title page. */
	.sheet { display: flex; flex-direction: column; box-sizing: border-box; width: 100%; height: 100%; padding: 14px; overflow: hidden; background: var(--w-lift); color: var(--w-text); text-align: start; }
	.sheet--model { background: linear-gradient(var(--w-line) 1px, transparent 1px) 0 0 / 24px 24px, linear-gradient(90deg, var(--w-line) 1px, transparent 1px) 0 0 / 24px 24px, var(--w-lift); }
	.sheet__type { display: flex; align-items: center; gap: 6px; color: var(--w-mute); font: var(--w-t-mono); }
	.sheet strong { display: -webkit-box; margin-top: 10px; overflow: hidden; font: var(--w-t-heading); -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow-wrap: anywhere; }
	.sheet__opens { margin-top: auto; color: var(--w-mute); font: var(--w-t-small); }

	.gallery-drop { position: absolute; z-index: 2; inset: 0; display: grid; place-items: center; background: color-mix(in srgb, var(--w-bg) 88%, transparent); outline: 2px dashed var(--w-accent); outline-offset: -12px; pointer-events: none; }
	.gallery-drop span { display: flex; align-items: center; gap: 10px; font: var(--w-t-heading); }

	/* Too narrow for one line: Upload stays beside the search, the filter and the spoiler switch go under them. */
	@container stage (max-width: 719.98px) {
		.gallery-search { flex: 1 1 140px; }
		.gallery-add { display: contents; }
		.gallery-tools > :global(.w-seg) { order: 1; }
		.gallery-tools .gallery-hide { order: 1; margin-inline-start: auto; }
		.gallery-people { order: 2; }
	}
	@container stage (max-width: 599.98px) {
		.works { --row: 170px; }
	}
</style>
