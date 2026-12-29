<script lang="ts">
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { shownUrl, signedUploadUrl } from '$lib/fileLinks/uploadLinkStore';
	import { onDestroy, onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
	import { currentChannel, currentUser, channels, serverMembers, users } from '$lib/socket';
	import {
		createGalleryWorkspace,
		formatGalleryTime,
		getCreatorInitial,
		GALLERY_RECENT_COUNT,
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
		loadGallery,
		refresh,
		uploadGalleryImages,
		setSpoiler,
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
	import { _ } from '$lib/i18n';
	import { inkFor } from '$lib/theme/identity';
	import { confirmAction } from '$lib/confirm';
	import Menu from './ui/Menu.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import Icon from './ui/Icon.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import Segmented from './ui/Segmented.svelte';
	import SpoilerCover from './ui/SpoilerCover.svelte';
	import Switch from './ui/Switch.svelte';
	import GalleryLightbox from './GalleryLightbox.svelte';
	import { mayOfferItemRemoval } from './media-albums/albumItemRemoval';
	import { galleryRef } from '$lib/galleryRef';
	import { coverAgain, isCovered, uncover } from '$lib/spoilers';
	import { showToast } from '$lib/toast';
	import { initObjectRefRegistry, registerObjectRef } from '$lib/objectRefRegistry';
	import { openShareModal } from '$lib/shareStore';
	import { pendingNav, takePendingNav } from '$lib/pendingNav';
	import { openModelAssetAt } from '$lib/modelOpenActions';
	import { mediaUrl } from '$lib/mediaUrl';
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
	/** The viewer keeps its order while others add works, and shows each one as it is now. */
	$: syncViewer(allItems);
	function syncViewer(works: GalleryItem[]) {
		if (!lightboxVisible) return;
		const selected = lightboxItems[lightboxIndex]?.id;
		const latest = new Map(works.map((item) => [item.id, item]));
		lightboxItems = lightboxItems.flatMap((item) => latest.get(item.id) ?? []);
		const index = lightboxItems.findIndex((item) => item.id === selected);
		if (index < 0) lightboxVisible = false;
		lightboxIndex = Math.max(0, index);
	}
	let recentItems: GalleryItem[] = [];
	let loadedChannelId: string | null = null;

	let uploadInputElement: HTMLInputElement | null = null;
	let isUploading = false;
	let uploadErrorList: string[] = [];
	let uploadNoticeText: string | null = null;
	/** What is added next is a spoiler. Off again after it, like the choice for a message. */
	let uploadAsSpoiler = false;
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

	function resetChannelState() {
		lightboxVisible = false;
		lightboxItems = [];
		menuOpen = false;
		lightboxIndex = 0;
		searchQuery = '';
		activeTypeFilter = 'all';
		activeCreatorFilter = null;
		isUploading = false;
		uploadErrorList = [];
		uploadNoticeText = null;
		uploadAsSpoiler = false;
		isDragOver = false;
		dragDepth = 0;
	}

	// Single guarded load per channel — no duplicate initial loads.
	$: if (effectiveChannel && effectiveChannel !== loadedChannelId) {
		loadedChannelId = effectiveChannel;
		resetChannelState();
		loadGallery(effectiveChannel);
	}

	$: if (!effectiveChannel && loadedChannelId) {
		loadedChannelId = null;
		resetChannelState();
	}

	initObjectRefRegistry();

	$: if (allItems.length > 0 && effectiveChannel) {
		for (const item of allItems) registerObjectRef(galleryRef(item, effectiveChannel));
	}

	let menuAnchor: HTMLElement | null = null;
	let menuOpen = false;
	let menuId = '';
	$: menuWork = menuOpen ? allItems.find((item) => item.id === menuId) : undefined;
	let removing = false;

	function actions(event: MouseEvent, item: GalleryItem) {
		menuAnchor = event.currentTarget as HTMLElement;
		menuId = item.id;
		menuOpen = true;
	}

	async function requestRemoval(item: GalleryItem) {
		if (removing || !mayCover(item)) return;
		removing = true;
		try {
			await removeWork(item, async () => await confirmAction({
				title: $_('gallery.remove_title', { values: { name: item.attachmentName } }),
				body: $_('gallery.remove_body', { values: { album: item.albumName } }),
				confirm: $_('gallery.remove'),
				cancel: $_('common.cancel'),
				danger: true
			}) && mayCover(item));
		} catch {
			showToast($_('gallery.remove_failed'), 'error');
		} finally {
			removing = false;
		}
	}

	function shareGalleryItem(item: GalleryItem) {
		openShareModal(galleryRef(item, effectiveChannel));
	}

	$: roomCovered = $channels.find((channel) => channel.id === effectiveChannel)?.forceSpoiler === true;
	$: coveredNow = (item: GalleryItem) => $isCovered(item.id, item.spoiler, roomCovered);

	/** Who may take a work out may cover it. The server decides again. */
	$: mayCover = (item: GalleryItem) => mayOfferItemRemoval(
		item, item.albumOwner, $currentUser?.dbUserId ?? null, ['owner', 'admin', 'mod'].includes(($currentUser?.highestRole ?? '').toLowerCase())
	);
	async function markSpoiler(item: GalleryItem, spoiler: boolean) {
		try {
			await setSpoiler(item, spoiler);
			if (spoiler) coverAgain(item.id);
		} catch (error) {
			showToast(error instanceof Error ? error.message : $_('gallery.spoiler_failed'), 'error');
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

	$: if (preview && previewWorkId && allItems.length) {
		const idx = allItems.findIndex(item => item.id === previewWorkId);
		if (idx >= 0) openOnceDrawn(idx);
	}
	/** Opened inside the pass that brings the works, the viewer would come up without any of them. */
	function openOnceDrawn(index: number) {
		const items = allItems;
		void tick().then(() => openLightbox(index, items));
	}

	// C2: deep-link handoff after items load — peek first, take only on hit
	$: if (!preview && effectiveChannel && allItems.length > 0) {
		const pending = $pendingNav;
		if (
			pending?.kind === 'gallery_work' &&
			(!pending.channelId || pending.channelId === effectiveChannel)
		) {
			const idx = allItems.findIndex((item) => item.id === pending.workId);
			if (idx >= 0) {
				takePendingNav('gallery_work', effectiveChannel);
				openOnceDrawn(idx);
			}
		}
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
		if (coveredNow(items[index])) uncover(items[index].id);
		else openLightbox(index, items);
	}

	/** Photos and video open in the lightbox; models and documents hand off to the viewer that owns them. */
	function openLightbox(index: number, items: GalleryItem[]) {
		const picked = items[index];
		const kind = picked ? guessGalleryMediaKind(picked.attachmentMime, picked.attachmentName) : 'image';
		// Relative /uploads paths must resolve against the Wabi server, not the page origin (desktop shell, multi-server).
		const resolvedUrl = picked ? plainUploadUrl(mediaUrl(picked.attachmentUrl)) : '';
		if (picked && kind === 'model') {
			try { openModelAssetAt({ src: resolvedUrl, fileName: picked.attachmentName, source: 'chat' }, { kind: 'workspace' }); } catch { /* the viewer reports its own errors */ }
			return;
		}
		if (picked && kind === 'document') {
			if (/\.(md|txt)$/i.test(picked.attachmentName)) {
				void fetchUpload(resolvedUrl).then((response) => response.text()).then((text) => openReaderDocument(picked.attachmentName, text, /\.md$/i.test(picked.attachmentName) ? 'markdown' : 'text', 'generated')).catch(() => window.open(resolvedUrl, '_blank', 'noopener'));
			} else if (isBookFile(picked.attachmentName)) {
				void openUploadedBook(picked.attachmentName, resolvedUrl);
			} else {
				void signedUploadUrl(resolvedUrl).then((url) => window.open(url, '_blank', 'noopener'));
			}
			return;
		}
		lightboxIndex = index;
		lightboxItems = items;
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
		await runGalleryUpload(files);
	}

	function handleDragEnter(event: DragEvent) {
		event.preventDefault();
		dragDepth++;
		isDragOver = true;
	}

	function handleDragOver(event: DragEvent) {
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
	}

	function handleDragLeave(event: DragEvent) {
		event.preventDefault();
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragOver = false;
	}

	async function handleDrop(event: DragEvent) {
		event.preventDefault();
		dragDepth = 0;
		isDragOver = false;
		const files = Array.from(event.dataTransfer?.files || []);
		if (files.length === 0) return;
		await runGalleryUpload(files);
	}

	/** Paste images or files from the clipboard into the open gallery (not while typing in a field). */
	function handlePaste(event: ClipboardEvent) {
		const target = event.target;
		if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable]'))) return;
		const files = Array.from(event.clipboardData?.files || []);
		if (files.length === 0) return;
		event.preventDefault();
		void runGalleryUpload(files.map(namePastedFile));
	}

	/** A pasted screenshot arrives as "image.png" every time; give each one its own name. */
	function namePastedFile(file: File, index: number): File {
		if (file.name && !/^image\.[a-z0-9]+$/i.test(file.name)) return file;
		const extension = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
		const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
		return new File([file], `pasted-${stamp}${index ? `-${index + 1}` : ''}.${extension}`, { type: file.type });
	}

	async function runGalleryUpload(files: File[]) {
		if (!effectiveChannel || isUploading) return;
		if (files.length === 0) return;
		const channel = $channels.find((ch) => ch.id === effectiveChannel) || null;
		isUploading = true;
		uploadErrorList = [];
		uploadNoticeText = null;
		try {
			const result = await uploadGalleryImages(effectiveChannel, files, channel?.name, uploadAsSpoiler);
			if (result.uploaded > 0) {
				uploadAsSpoiler = false;
				uploadNoticeText =
					result.errors.length > 0
						? $_('gallery.uploaded_some', { values: { count: result.uploaded, total: files.length } })
						: $_(result.uploaded === 1 ? 'gallery.uploaded_one' : 'gallery.uploaded_other', { values: { count: result.uploaded } });
			}
			if (result.errors.length > 0) {
				uploadErrorList = result.errors;
			}
		} finally {
			isUploading = false;
		}
	}

	// What others add appears by itself; the filters, the search and an open picture stay.
	let live: RoomWatch | undefined;
	onMount(() => {
		if (preview) return;
		live = watchRoom({
			kind: 'gallery',
			channelId: () => effectiveChannel,
			busy: () => isUploading || get(galleryLoadingStore),
			look: async () => !effectiveChannel || refresh(effectiveChannel)
		});
		return () => live?.stop();
	});
	$: if (!isUploading && !isLoading) live?.settled();

	onDestroy(() => {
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

<svelte:window on:paste={handlePaste} />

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
		<img src={shownUrl(item.attachmentUrl)} alt={covered ? '' : item.attachmentName} loading="lazy" decoding="async" on:load={(event) => { const image = event.currentTarget; if (image instanceof HTMLImageElement) noteShape(item.id, image.naturalWidth, image.naturalHeight); }} />
	{/if}
{/snippet}

{#snippet work(item: GalleryItem, index: number, items: GalleryItem[], hook: string, named: boolean)}
	{@const creator = named ? creatorOf(item) : null}
	{@const covered = coveredNow(item)}
	<li class="work" style="--shape: {shapeOf(item, shapes)}">
		<button
			type="button"
			class="work__open {hook}"
			aria-label={covered ? $_('gallery.show_spoiler') : $_('gallery.open_work', { values: { name: item.attachmentName } })}
			title={covered ? $_('gallery.show_spoiler') : undefined}
			on:click={() => pressWork(index, items)}
			on:contextmenu|stopPropagation={(event) => { event.preventDefault(); actions(event, item); }}
		><SpoilerCover on={covered}>{@render cover(item, covered)}</SpoilerCover></button>
		<div class="work__line">
			{#if creator}
				<button type="button" class="work__by" on:click={() => toggleCreatorFilter(creator)}>{creator.username}</button>
			{:else if covered}
				<span class="work__name">{$_('gallery.spoiler')}</span>
			{:else}
				<span class="work__name" title={item.attachmentName}>{item.caption || item.attachmentName}</span>
			{/if}
			<time>{formatGalleryTime(item.uploadedAt)}</time>
			<button type="button" class="w-ibtn work-more" aria-haspopup="menu" aria-expanded={menuWork?.id === item.id}
				aria-label={$_('gallery.work_actions', { values: { name: covered ? $_('gallery.spoiler') : item.attachmentName } })}
				title={$_('messages.viewer.more_actions')} on:click={(event) => actions(event, item)}><Icon name="more" /></button>
		</div>
	</li>
{/snippet}

{#snippet spoilerChoice()}
	<label class="gallery-hide" title={$_('gallery.upload_spoiler_hint')}><Switch bind:checked={uploadAsSpoiler} label={$_('gallery.upload_spoiler')} disabled={isUploading} /><span>{$_('gallery.upload_spoiler')}</span></label>
{/snippet}

<div
	class="gallery-channel"
	role="group"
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
						<span class="stamp" style={$inkFor(creator.color)} aria-hidden="true">{getCreatorInitial(creator.username)}</span>{creator.username}
					</button>
				{/each}
			</div>
		{/if}
		<div class="gallery-add">
			{@render spoilerChoice()}
			<button type="button" class="w-btn w-btn--primary gallery-upload" aria-busy={isUploading} disabled={isUploading || !effectiveChannel} on:click={triggerUploadPicker}><Icon name="upload" size={16} />{$_('gallery.upload')}</button>
		</div>
	</div>
	{/if}

	<div class="gallery-content">
		{#if uploadNoticeText}<p class="gallery-uploaded" role="status"><Icon name="check" size={16} />{uploadNoticeText}</p>{/if}
		{#if uploadErrorList.length > 0}
			<Notice title={$_('gallery.upload_failed')} ondismiss={() => (uploadErrorList = [])} dismissLabel={$_('common.close')}>
				{#each uploadErrorList.slice(0, 3) as uploadError}<span class="gallery-fault">{uploadError}</span>{/each}
				{#if uploadErrorList.length > 3}<span class="gallery-fault">{$_('gallery.more_errors', { values: { count: uploadErrorList.length - 3 } })}</span>{/if}
			</Notice>
		{/if}
		{#if warning}<Notice class="gallery-warning" tone="warn" title={warning} onretry={() => effectiveChannel && loadGallery(effectiveChannel)} retryLabel={$_('common.retry')} />{/if}

		{#if isLoading}
			<div class="gallery-loading works" aria-hidden="true">
				{#each [1.4, 0.8, 1.5, 1, 1.4, 0.7, 1.6, 1.2] as shape}<span class="work w-skel" style="--shape: {shape}"></span>{/each}
			</div>
		{:else if error}
			<Notice class="gallery-error" title={error} onretry={() => effectiveChannel && loadGallery(effectiveChannel)} retryLabel={$_('common.retry')} />
		{:else if viewState === 'empty'}
			<EmptyState icon="image" title={$_('gallery.empty_title')} text={$_('gallery.empty_text')}>
				{#snippet actions()}<button type="button" class="w-btn w-btn--primary" disabled={isUploading || !effectiveChannel} on:click={triggerUploadPicker}>{$_('gallery.upload')}</button>{@render spoilerChoice()}{/snippet}
			</EmptyState>
		{:else}
			{#if activeCreatorFilter && creatorHeader}
				<header class="gallery-person">
					{#if creatorHeader.bannerUrl}<img class="gallery-person__banner" src={shownUrl(creatorHeader.bannerUrl)} alt="" />{/if}
					<span class="stamp stamp--lg" style={$inkFor(creatorHeader.color)} aria-hidden="true">{getCreatorInitial(creatorHeader.username)}</span>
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

	{#if menuWork}
		{@const work = menuWork}
		<Menu bind:open={menuOpen} anchor={menuAnchor} label={$_('messages.viewer.more_actions')} align="end"
			heading={coveredNow(work) ? $_('gallery.spoiler') : work.attachmentName}
			items={[
				{ id: 'share', label: $_('gallery.share'), onSelect: () => shareGalleryItem(work) },
				...(mayCover(work) ? [{ id: 'remove', label: $_('gallery.remove'), icon: 'trash' as const, danger: true, disabled: removing, onSelect: () => void requestRemoval(work) }] : [])
			]} />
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
		{mayCover}
		onRemove={requestRemoval}
		{removing}
		onSpoiler={markSpoiler}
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
	.stamp { display: grid; flex: none; place-items: center; width: 20px; height: 20px; border-radius: var(--w-avr); background: var(--disc, var(--w-raise)); color: var(--on, var(--w-text)); font: 600 calc(10px * var(--w-fs)) / 1 var(--w-serif); }
	.stamp--lg { width: 40px; height: 40px; font-size: calc(17px * var(--w-fs)); }

	.gallery-content { flex: 1; min-height: 0; overflow-y: auto; padding: 8px var(--w-gutter) 40px; }
	.gallery-content > :global(.w-notice) { margin-bottom: 16px; }
	.gallery-uploaded { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; color: var(--w-mute); font: var(--w-t-small); }
	.gallery-uploaded > :global(svg) { color: var(--w-ok); }
	.gallery-fault { display: block; }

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
	.work { flex: var(--shape) 1 calc(var(--shape) * var(--row)); min-width: 0; max-width: 100%; }
	span.work { aspect-ratio: var(--shape); height: auto; border-radius: var(--radius-sm); }
	.strip { overflow-x: auto; padding-bottom: 8px; scroll-snap-type: x proximity; }
	.strip .work { flex: none; width: calc(var(--shape) * 180px); scroll-snap-align: start; }

	.work__open { position: relative; display: block; width: 100%; margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-sm); background: var(--w-sink); aspect-ratio: var(--shape); cursor: pointer; }
	.work__open :is(img, video) { display: block; width: 100%; height: 100%; object-fit: cover; }
	.work__open::after { content: ''; position: absolute; inset: 0; border: var(--w-bw) solid var(--w-line); border-radius: inherit; pointer-events: none; transition: border-color var(--w-dur-1) var(--w-ease); }
	.work__open:hover::after { border-color: var(--w-text); }
	.work__open:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.work__kind { position: absolute; inset-block-end: 8px; inset-inline-start: 8px; display: grid; place-items: center; width: 24px; height: 24px; border-radius: var(--radius-sm); background: var(--w-bg); color: var(--w-text); }
	.work-more { flex: none; min-width: 32px; min-height: 32px; }
	@media (pointer: coarse) { .work-more { min-width: 44px; min-height: 44px; } }
	.work__line { display: flex; align-items: center; justify-content: space-between; gap: 5px; min-width: 0; margin-top: 6px; color: var(--w-mute); font: var(--w-t-small); }
	.work__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.work__by { min-width: 0; margin: 0; padding: 0; overflow: hidden; border: 0; background: none; color: inherit; font: inherit; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
	.work__by:hover { color: var(--w-text); text-decoration: underline; text-underline-offset: 3px; }
	.work__by:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.work__line time { flex: none; color: var(--w-faint); font: var(--w-t-micro); font-variant-numeric: tabular-nums; }

	/* A document or a model has no picture: its cover is a plain title page. */
	.sheet { display: flex; flex-direction: column; box-sizing: border-box; width: 100%; height: 100%; padding: 14px; overflow: hidden; background: var(--w-lift); color: var(--w-text); text-align: start; }
	.sheet--model { background: linear-gradient(var(--w-line) 1px, transparent 1px) 0 0 / 24px 24px, linear-gradient(90deg, var(--w-line) 1px, transparent 1px) 0 0 / 24px 24px, var(--w-lift); }
	.sheet__type { display: flex; align-items: center; gap: 6px; color: var(--w-mute); font: var(--w-t-mono); }
	.sheet strong { display: -webkit-box; margin-top: 10px; overflow: hidden; font: var(--w-t-heading); -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow-wrap: anywhere; }
	.sheet__opens { margin-top: auto; color: var(--w-mute); font: var(--w-t-small); }

	.gallery-drop { position: absolute; z-index: 2; inset: 0; display: grid; place-items: center; background: color-mix(in srgb, var(--w-bg) 88%, transparent); outline: 2px dashed var(--w-accent); outline-offset: -12px; pointer-events: none; }
	.gallery-drop span { display: flex; align-items: center; gap: 10px; font: var(--w-t-heading); }

	@container stage (max-width: 599.98px) {
		.works { --row: 170px; }
		.gallery-search { flex: 1 1 140px; }
		.gallery-tools > :global(.w-seg) { order: 1; }
	}
</style>
