<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { markOwnDrag } from '$lib/fileLinks/takeFile';
	import { _, dateLocale } from '$lib/i18n';
	import { onMount, onDestroy, tick } from 'svelte';
	import { get } from 'svelte/store';
	import type { GalleryItem, GalleryCreator } from '$lib/galleryStore';
	import { getCreatorInitial, formatGalleryTime } from '$lib/galleryStore';
	import { currentUser, serverMembers, users } from '$lib/socket';
	import { inkFor } from '$lib/theme/identity';
	import MediaViewer from './message/MediaViewer.svelte';
	import ProfileMedia from './ProfileMedia.svelte';
	import Icon from './ui/Icon.svelte';
	import Notice from './ui/Notice.svelte';
	import PhotoInSteps from './ui/PhotoInSteps.svelte';
	import PhotoProgress from './ui/PhotoProgress.svelte';
	import SpoilerCover from './ui/SpoilerCover.svelte';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import { closeThingMenu, openedThing } from '$lib/context-menu/openThing';
	import ZoomButtons from './ui/ZoomButtons.svelte';
	import { confirmAction, isConfirmOpen } from '$lib/confirm';
	import { openShareModal } from '$lib/shareStore';
	import { sharedGalleryRef } from '$lib/galleryRef';
	import { mediaUrl } from '$lib/mediaUrl';
	import { listedPicture } from '$lib/listedPicture';
	import { guessGalleryMediaKind } from '$lib/galleryFilter';
	import { uncover } from '$lib/spoilers';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { createPictureZoom } from '$lib/zoom/pictureZoom';
	import {
		createGalleryFeedbackSession,
		shouldClearFeedbackDraft,
		type GalleryFeedback,
		type GalleryFeedbackFault,
		type FeedbackDraftSnapshot
	} from '$lib/galleryFeedbackStore';

	export let visible = false;
	export let items: GalleryItem[] = [];
	export let currentIndex = 0;
	export let creators: GalleryCreator[] = [];
	// Feedback can come from anyone, not only people with works here, so names come from the
	// whole member list (whoever is online last, for their live profile).
	$: feedbackAuthors = new Map(
		[...$serverMembers, ...$users]
			.filter((user) => typeof user.dbUserId === 'number')
			.map((user) => [user.dbUserId as number, { username: user.username, color: user.color || user.roleColor }])
	);
	export let onFilterByCreator: (creator: GalleryCreator) => void = () => {};
	export let channelId: string | null = null;
	export let workId: string | null = null;
	/** Whether a work is still under its spoiler cover for this person. */
	export let covered: (item: GalleryItem) => boolean = () => false;
	/** Whether it has to stay covered where it is shared to. */
	export let coveredOutside: (item: GalleryItem) => boolean = () => false;
	/** The work with the menu of its tile. */
	export let workThing: (item: GalleryItem) => Thing;
	/** Works that are being taken out of the gallery right now. */
	export let leaving: ReadonlySet<string> = new Set();
	/** Models of this gallery that a shader can lie on. */
	export let models: { src: string; name: string }[] = [];
	/** The work that was pressed to get here. */
	export let pressed: string | null = null;

	// One session per mounted lightbox: its own items/loading/error stores,
	// request lifetime, and disposal. Nothing is shared across servers,
	// accounts, channels, works, or simultaneous lightboxes.
	const feedbackSession = createGalleryFeedbackSession();
	const {
		feedbackItems: feedbackItemsStore,
		feedbackLoading: feedbackLoadingStore,
		feedbackError: feedbackErrorStore,
		feedbackListed: feedbackListedStore
	} = feedbackSession;

	$: currentItem = items[currentIndex] || null;
	$: shownId = visible ? currentItem?.id : undefined;
	// Another one stands here now, such as when somebody removed this one: its menu goes with it.
	$: if (shownId) closeThingMenu();
	$: isHidden = currentItem !== null && covered(currentItem);
	$: shareRecord = currentItem ? sharedGalleryRef(currentItem, channelId || '', coveredOutside(currentItem)) : null;
	$: currentCreator = currentItem?.creator
		? creators.find((c) => c.dbUserId === currentItem?.creator?.dbUserId) || null
		: null;

	$: facts = currentItem ? [currentItem.albumName, items.length > 1 ? `${currentIndex + 1} / ${items.length}` : ''].filter(Boolean) : [];

	// A clip plays on its own controls, so there is no spot to press: what people say is about the
	// whole of it. The server keeps a spot with every comment, so a clip's is always its middle.
	const isVideo = (item: GalleryItem) => guessGalleryMediaKind(item.attachmentMime, item.attachmentName) === 'video';
	const isShader = (item: GalleryItem) => guessGalleryMediaKind(item.attachmentMime, item.attachmentName) === 'shader';
	$: shaderHere = currentItem !== null && isShader(currentItem);
	$: isClip = currentItem !== null && (isVideo(currentItem) || isShader(currentItem));

	/** Looking closely at the picture on screen. The next one is whole again. */
	const zoom = createPictureZoom();
	/** How far the picture itself is, behind its small copy. */
	let stage: 'coming' | 'here' | 'failed' = 'coming';
	$: canZoom = currentItem !== null && !isHidden && !isClip;

	$: feedbackMode = !!(channelId && workId);
	// Feedback identity follows the work on screen. Internal navigation moves
	// currentItem while the parent's workId prop may still name the opened
	// work; scoping to the visible item keeps markers, drafts, and saves on
	// the right resource either way.
	$: activeWorkId = feedbackMode ? currentItem?.id ?? workId : null;
	$: feedbackKey = channelId && activeWorkId ? `${channelId}::${activeWorkId}` : null;

	let feedbackList: GalleryFeedback[] = [];
	let feedbackLoading = false;
	let feedbackError: GalleryFeedbackFault | null = null;
	const FAULTS: Record<GalleryFeedbackFault, string> = {
		load: 'gallery.comments_not_loaded',
		add: 'gallery.comment_not_sent',
		delete: 'gallery.comment_not_deleted',
		session: 'gallery.comments_signed_out',
		context: 'gallery.comments_context'
	};
	$: feedbackList = $feedbackItemsStore;
	$: feedbackLoading = $feedbackLoadingStore;
	$: feedbackError = $feedbackErrorStore;
	/** Before the list is here, or when it does not come, nobody knows how many there are. */
	$: countKnown = $feedbackListedStore;

	$: if (visible && channelId && activeWorkId) {
		void feedbackSession.load(channelId, activeWorkId);
	}

	// What others say meanwhile appears by itself; the words in the field and the open comment stay.
	let live: RoomWatch | undefined;
	function follow(on: boolean) {
		if (on === !!live) return;
		live?.stop();
		live = on ? watchRoom({
			kind: 'gallery',
			channelId: () => channelId,
			busy: () => get(feedbackLoadingStore),
			look: async () => !channelId || !activeWorkId || feedbackSession.look(channelId, activeWorkId)
		}) : undefined;
	}
	$: follow(visible && feedbackMode);
	$: if (!feedbackLoading) live?.settled();

	// Independent drafts per work: navigating, closing, or reopening saves
	// the current marker/text under its own key and restores the next work's
	// draft. Text never moves across works.
	let drafts = new Map<string, FeedbackDraftSnapshot>();
	let activeDraftKey: string | null = null;
	let draftGeneration = 0;
	let pendingMarker: { x: number; y: number } | null = null;
	let composerText = '';
	let composerEl: HTMLTextAreaElement | null = null;
	let activeMarkerId: string | null = null;
	let feedbackEl: HTMLElement | null = null;

	const stopRetirement = feedbackSession.onRetired(() => {
		draftGeneration += 1;
		drafts.clear();
		activeDraftKey = null;
		pendingMarker = null;
		composerText = '';
		activeMarkerId = null;
	});

	function snapshotDraft(): FeedbackDraftSnapshot {
		return {
			marker: pendingMarker ? { x: pendingMarker.x, y: pendingMarker.y } : null,
			text: composerText
		};
	}

	function restoreDraftForKey(key: string | null) {
		if (key === activeDraftKey) return;
		if (activeDraftKey) drafts.set(activeDraftKey, snapshotDraft());
		activeDraftKey = key;
		const saved = key ? drafts.get(key) : undefined;
		pendingMarker = saved?.marker ? { ...saved.marker } : null;
		composerText = saved?.text ?? '';
		activeMarkerId = null;
	}

	$: restoreDraftForKey(visible ? feedbackKey : null);
	$: if (activeDraftKey) {
		const marker = pendingMarker ? { x: pendingMarker.x, y: pendingMarker.y } : null;
		drafts.set(activeDraftKey, { marker, text: composerText });
	}

	function close() {
		visible = false;
		// Drafts are saved under their work key by restoreDraftForKey when
		// visible flips, so closing preserves recoverable work for reopen.
	}

	function navigate(dir: number) {
		if (items.length <= 1) return;
		currentIndex = (currentIndex + dir + items.length) % items.length;
		activeMarkerId = null;
		// Marker/text follow the newly visible work via restoreDraftForKey;
		// never wipe them here or the previous work's draft would be lost.
	}

	function handleKeydown(e: KeyboardEvent) {
		if (!visible || e.defaultPrevented) return;
		// The arrows move the caret while someone is writing feedback, not the picture. Whatever lies on
		// top of the viewer (a menu, a question, the share window) has the keys to itself.
		const at = e.target instanceof HTMLElement && e.target !== document.body ? e.target : null;
		if (isConfirmOpen() || (at && (!at.closest('.viewer') || at.closest('input, textarea, video, [data-own-arrows]')))) return;
		if (canZoom && zoom.key(e)) { e.preventDefault(); return; }
		if (e.key === 'ArrowLeft') navigate(-1);
		if (e.key === 'ArrowRight') navigate(1);
	}

	onMount(() => {
		window.addEventListener('keydown', handleKeydown);
	});

	onDestroy(() => {
		window.removeEventListener('keydown', handleKeydown);
		stopRetirement();
		follow(false);
		feedbackSession.dispose();
	});

	function handleFilterByCreator() {
		if (currentCreator) {
			onFilterByCreator(currentCreator);
		}
	}

	let pressEl: HTMLElement | null = null;
	let standEl: HTMLElement | null = null;
	/** Where it was pressed counts now; the marker is set once it is no double tap, if the same work is still there. */
	function handleMediaPress(e: MouseEvent) {
		if (!feedbackMode || !pressEl?.contains(e.target as Node)) return;
		const spot = spotAt(e.clientX, e.clientY), work = activeWorkId;
		return () => { if (visible && work === activeWorkId) placeMarker(spot); };
	}
	/** Enter and Space press without a pointer: the marker goes in the middle of what is seen. */
	function placeMarkerByKey() {
		const seen = standEl?.getBoundingClientRect();
		if (seen && feedbackMode && pressEl) placeMarker(spotAt(seen.left + seen.width / 2, seen.top + seen.height / 2));
	}
	/** A place on the screen as one in the picture, in percent. */
	function spotAt(left: number, top: number): { x: number; y: number } {
		const rect = pressEl!.getBoundingClientRect();
		const share = (part: number, whole: number) => Math.min(100, Math.max(0, (part / whole) * 100));
		// Nothing of the picture is here yet, so there is no better place than its middle.
		if (!rect.width || !rect.height) return { x: 50, y: 50 };
		return { x: share(left - rect.left, rect.width), y: share(top - rect.top, rect.height) };
	}
	function placeMarker(spot: { x: number; y: number }) {
		// Words already typed stay: pressing again only moves the spot they are about.
		pendingMarker = spot;
		activeMarkerId = null;
		// The field is only writable once there is a marker to attach the words to.
		void tick().then(() => composerEl?.focus());
	}

	function handleMarkerClick(fb: GalleryFeedback) {
		activeMarkerId = activeMarkerId === fb.feedbackId ? null : fb.feedbackId;
		pendingMarker = null;
		if (activeMarkerId && feedbackEl) {
			const el = feedbackEl.querySelector(`[data-feedback-id="${fb.feedbackId}"]`) as HTMLElement | null;
			if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
		}
	}

	/** Comments of one's own that are being deleted right now. */
	let deleting: ReadonlySet<string> = new Set();
	async function deleteComment(fb: GalleryFeedback, place: number) {
		const room = channelId, work = activeWorkId, id = fb.feedbackId;
		if (!room || !work || deleting.has(id)) return;
		const sure = await confirmAction({
			title: $_('gallery.delete_comment_title'),
			body: fb.comment.length > 200 ? `${fb.comment.slice(0, 200).trimEnd()}…` : fb.comment,
			confirm: $_('gallery.delete_comment'),
			cancel: $_('common.cancel'),
			danger: true
		});
		if (!sure || deleting.has(id)) return;
		deleting = new Set(deleting).add(id);
		const gone = await feedbackSession.remove(room, work, id);
		deleting = new Set([...deleting].filter((other) => other !== id));
		if (!gone) return;
		if (activeMarkerId === id) activeMarkerId = null;
		await tick();
		// The button that had the keyboard went with the comment: go on at the next one.
		const rest = feedbackEl?.querySelectorAll<HTMLElement>('.said');
		if (document.activeElement === document.body) (rest?.[Math.min(place, rest.length - 1)] ?? feedbackEl)?.focus({ preventScroll: true });
	}

	function handleSidebarItemClick(fb: GalleryFeedback) {
		activeMarkerId = activeMarkerId === fb.feedbackId ? null : fb.feedbackId;
		if (activeMarkerId && canZoom) zoom.show(fb.xPercent, fb.yPercent);
	}

	/** Works whose comment is on its way: a second press must not send it twice. */
	let sending: ReadonlySet<string> = new Set();
	$: isSending = !!feedbackKey && sending.has(feedbackKey);
	async function handleSend() {
		const text = composerText.trim();
		if (!text || !channelId || !activeWorkId || !feedbackKey || sending.has(feedbackKey)) return;
		const spot = pendingMarker ?? (isClip ? { x: 50, y: 50 } : null);
		if (!spot) return;
		// Capture the saving scope and draft. Only a completion for this
		// exact snapshot may clear it: if the composer navigated on or kept
		// typing, the newer draft survives.
		const saveKey = feedbackKey;
		const saveGeneration = draftGeneration;
		const saved: FeedbackDraftSnapshot = {
			marker: pendingMarker ? { x: pendingMarker.x, y: pendingMarker.y } : null,
			text: composerText
		};
		sending = new Set(sending).add(saveKey);
		const id = await feedbackSession.add(channelId, activeWorkId, text, spot.x, spot.y);
		sending = new Set([...sending].filter((key) => key !== saveKey));
		if (!id || saveGeneration !== draftGeneration) return;
		const current = drafts.get(saveKey) ?? (saveKey === feedbackKey ? snapshotDraft() : null);
		if (shouldClearFeedbackDraft(saved, current)) {
			drafts.delete(saveKey);
			if (saveKey === feedbackKey) {
				pendingMarker = null;
				composerText = '';
			}
		}
	}

	function handleComposerKeydown(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			void handleSend();
		}
	}
</script>

{#snippet media(item: GalleryItem)}
	{#if isVideo(item)}
		<video src={shownUrl(item.attachmentUrl)} controls autoplay><track kind="captions" /></video>
	{:else if isShader(item)}
		{#await import('./shaders/ShaderView.svelte') then view}{#key item.id}<svelte:component this={view.default} src={plainUploadUrl(mediaUrl(item.attachmentUrl))} name={item.attachmentName} roomModels={() => models} big now={pressed === item.id} />{/key}{/await}
	{:else}
		{#key item.id}<PhotoInSteps small={shownUrl(listedPicture(item.attachmentUrl, item))} full={shownUrl(item.attachmentUrl)} alt={item.attachmentName} bind:stage />{/key}
	{/if}
{/snippet}

{#if visible && currentItem}
	{@const item = currentItem}
	<MediaViewer name={isHidden ? $_('gallery.spoiler') : item.attachmentName} {facts} onclose={close} tall={shaderHere && !isHidden}>
		{#snippet actions()}
			{#if canZoom}<ZoomButtons {zoom} />{/if}
			{#if shareRecord}
				{@const record = shareRecord}
				<button type="button" class="w-ibtn" aria-label={$_('gallery.share')} title={$_('gallery.share')} on:click={() => openShareModal(record)}><Icon name="share" /></button>
				<ThingDots thing={openedThing(workThing(item))} class="w-ibtn" label={$_('messages.viewer.more_actions')} />
			{/if}
		{/snippet}

		<div class="stand" bind:this={standEl} use:zoom.frame={{ onpress: handleMediaPress }} class:stand--leaving={leaving.has(item.id)} aria-busy={leaving.has(item.id)} role="group" use:thing={openedThing(workThing(item))} on:dragstart={markOwnDrag}>
			{#if isHidden}
				<button type="button" class="picture picture--hidden" aria-label={$_('gallery.show_spoiler')} on:click={() => uncover(item.id)}>
					<SpoilerCover on own />
				</button>
			{:else if feedbackMode && !isClip}
				<div class="picture" use:zoom.picture={item.id}>
					<div
						class="picture__press"
						bind:this={pressEl}
						role="button"
						tabindex="0"
						aria-label={$_('gallery.place_marker_on_media')}
						on:click={(event) => { if (event.detail === 0) placeMarkerByKey(); }}
						on:keydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); placeMarkerByKey(); } }}
					>{@render media(item)}</div>
					{#if feedbackList.length > 0 || pendingMarker}
						<div class="lightbox-markers">
							{#each feedbackList as fb, idx (fb.feedbackId)}
								<button
									type="button"
									class="marker"
									class:active={activeMarkerId === fb.feedbackId}
									style="left: {fb.xPercent}%; top: {fb.yPercent}%"
									on:click|stopPropagation={() => handleMarkerClick(fb)}
									aria-label={$_('gallery.feedback_marker', { values: { n: idx + 1 } })}
								>{idx + 1}</button>
							{/each}
							{#if pendingMarker}<div class="marker marker--new" style="left: {pendingMarker.x}%; top: {pendingMarker.y}%"></div>{/if}
						</div>
					{/if}
				</div>
			{:else if isClip}
				<div class="picture" class:picture--shader={shaderHere} class:picture--steps={items.length > 1}>{@render media(item)}</div>
			{:else}
				<div class="picture" use:zoom.picture={item.id}>{@render media(item)}</div>
			{/if}
		</div>
		{#if canZoom}<PhotoProgress bind:stage />{/if}
		{#if items.length > 1}
			<button type="button" class="w-ibtn step step--back" class:step--low={shaderHere && !isHidden} on:click={() => navigate(-1)} aria-label={$_('gallery.previous')} title={$_('gallery.previous')}><Icon name="chevLeft" /></button>
			<button type="button" class="w-ibtn step step--on" class:step--low={shaderHere && !isHidden} on:click={() => navigate(1)} aria-label={$_('gallery.next')} title={$_('gallery.next')}><Icon name="chevRight" /></button>
		{/if}

		{#snippet aside()}
			<div class="maker">
				<span class="stamp" style={$inkFor(currentCreator?.color)} aria-hidden="true">{#if currentCreator?.profilePicture}<ProfileMedia src={mediaUrl(currentCreator.profilePicture)} decorative />{:else}{currentCreator ? getCreatorInitial(currentCreator.username) : '?'}{/if}</span>
				<div>
					<p>{currentCreator?.username ?? $_('gallery.unknown_creator')}</p>
					<time>{formatGalleryTime(item.uploadedAt, $dateLocale)}</time>
				</div>
				{#if currentCreator}<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => { handleFilterByCreator(); close(); }}>{$_('gallery.more_by', { values: { name: currentCreator.username } })}</button>{/if}
			</div>
			{#if item.caption && !isHidden}<p class="caption">{item.caption}</p>{/if}
			{#if isHidden}
				<!-- What people say about it can give it away as well. -->
				<p class="quiet quiet--hidden">{$_('gallery.spoiler_hides')}</p>
			{:else if feedbackMode}
				<div class="feedback" tabindex="-1" bind:this={feedbackEl}>
					<header><h3>{countKnown ? $_('gallery.feedback_count', { values: { count: feedbackList.length } }) : $_('gallery.feedback')}</h3></header>
					{#if feedbackError}<div class="fault"><Notice title={$_(FAULTS[feedbackError])} onretry={(feedbackError === 'load' || (feedbackError !== 'session' && !countKnown)) && channelId && activeWorkId ? () => void feedbackSession.load(channelId, activeWorkId) : undefined} retryLabel={$_('common.retry')} /></div>{/if}
					<div class="notes">
						{#if feedbackLoading && feedbackList.length === 0}
							<p class="quiet">{$_('gallery.loading_feedback')}</p>
						{:else if !countKnown}
							<!-- Said above. Nobody knows yet whether there are any. -->
						{:else if feedbackList.length === 0}
							<p class="quiet">{$_(shaderHere ? 'shader.say' : isClip ? 'gallery.empty_clip' : 'gallery.no_feedback')}</p>
						{:else}
							{#each feedbackList as fb, idx (fb.feedbackId)}
								{@const author = feedbackAuthors.get(fb.authorUserId) || creators.find((c) => c.dbUserId === fb.authorUserId)}
								{@const going = deleting.has(fb.feedbackId)}
								<div class="note" class:active={activeMarkerId === fb.feedbackId} class:note--leaving={going} aria-busy={going}>
									<button
										type="button"
										class="said"
										data-feedback-id={fb.feedbackId}
										aria-label={$_('gallery.feedback_item', { values: { n: idx + 1 } })}
										aria-pressed={activeMarkerId === fb.feedbackId}
										on:click={() => handleSidebarItemClick(fb)}
									>
										<span class="said__n">{idx + 1}</span>
										<span class="said__words">
											<span class="lightbox-feedback-comment">{fb.comment}</span>
											<span class="said__by"><b style={$inkFor(author?.color)}>{author?.username ?? $_('gallery.user_number', { values: { id: fb.authorUserId } })}</b> {formatGalleryTime(fb.createdAtMicros > 1e12 ? Math.floor(fb.createdAtMicros / 1000) : fb.createdAtMicros, $dateLocale)}</span>
										</span>
									</button>
									{#if fb.authorUserId === $currentUser?.dbUserId}
										<button type="button" class="w-ibtn note__delete" aria-label={$_('gallery.delete_comment')} title={$_('gallery.delete_comment')} on:click={() => void deleteComment(fb, idx)}><Icon name="trash" size={16} /></button>
									{/if}
								</div>
							{/each}
						{/if}
					</div>
					<div class="compose">
						<textarea
							bind:this={composerEl}
							class="w-field lightbox-feedback-input"
							placeholder={pendingMarker || isClip ? $_('gallery.placeholder_add_comment') : $_('gallery.placeholder_click_then_type')}
							bind:value={composerText}
							on:keydown={handleComposerKeydown}
							disabled={!pendingMarker && !isClip}
							rows="2"
						></textarea>
						<button type="button" class="w-btn w-btn--primary" on:click={handleSend} aria-busy={isSending} disabled={isSending || !composerText.trim() || !(pendingMarker || isClip)} aria-label={$_('gallery.send_feedback')} title={$_('gallery.send_feedback')}><Icon name="send" size={16} /></button>
					</div>
				</div>
			{/if}
		{/snippet}
	</MediaViewer>
{/if}

<style>
	/* The box around the picture is exactly the picture: a marker is kept as a place within it, and
	   drawn inside it, so it sits on the spot that was pressed. */
	.stand { display: grid; place-items: center; width: 100%; height: 100%; min-width: 0; min-height: 0; container-type: size; transition: opacity var(--w-dur-1) var(--w-ease); }
	.stand--leaving { opacity: 0.45; }
	.picture { position: relative; max-width: 100%; max-height: 100%; }
	.picture :is(img, video) { display: block; max-width: 100cqw; max-height: 100cqh; object-fit: contain; }
	.picture--shader { width: 100%; height: 100%; user-select: auto; -webkit-user-select: auto; }
	/* Its sliders reach to the side, so the arrows stand under it. */
	.picture--shader.picture--steps { box-sizing: border-box; padding-bottom: 52px; }
	.picture--hidden { margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-sm); background: none; cursor: pointer; }
	.picture--hidden:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.picture__press { cursor: crosshair; }
	/* Nothing in it can be marked as text while a hand moves it. */
	.stand { user-select: none; -webkit-user-select: none; }
	.picture__press:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }

	/* The layer never takes a press meant for the picture; the saved markers on it do. */
	.lightbox-markers { position: absolute; inset: 0; pointer-events: none; }
	.marker { position: absolute; display: grid; place-items: center; box-sizing: border-box; width: 24px; height: 24px; margin: 0; padding: 0; border: 2px solid var(--w-bg); border-radius: var(--w-avr); background: var(--w-text); color: var(--w-bg); font: 600 calc(11px * var(--w-fs)) / 1 var(--w-mono); translate: -50% -50%; scale: calc(1 / var(--closer, 1)); cursor: pointer; pointer-events: auto; }
	/* Small enough to leave the picture visible; the finger gets more than it sees. */
	@media (pointer: coarse) { .marker::after { content: ''; position: absolute; inset: -12px; } }
	.marker.active { background: var(--w-accent); color: var(--w-on-accent); }
	.marker:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.marker--new { border: 2px solid var(--w-accent); background: color-mix(in srgb, var(--w-bg) 60%, transparent); pointer-events: none; }

	.step { position: absolute; top: 50%; width: 44px; height: 44px; border: var(--w-bw) solid var(--w-line-strong); background: var(--w-bg); translate: 0 -50%; }
	.step--back { left: 16px; }
	.step--on { right: 16px; }
	.step--low { top: auto; bottom: 12px; translate: none; }

	.maker { display: flex; flex: none; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: var(--w-bw) solid var(--w-line); }
	.maker > div { flex: 1; min-width: 0; }
	.maker p { margin: 0; overflow: hidden; font: var(--w-t-label); text-overflow: ellipsis; white-space: nowrap; }
	.maker time { color: var(--w-faint); font: var(--w-t-micro); }
	.maker button { flex: 0 1 auto; min-width: 0; }
	.stamp { display: grid; flex: none; place-items: center; width: 32px; height: 32px; overflow: hidden; border-radius: var(--w-avr); background: var(--disc, var(--w-raise)); color: var(--on, var(--w-text)); font: 600 calc(14px * var(--w-fs)) / 1 var(--w-serif); }
	.stamp > :global(:is(img, canvas)) { width: 100%; height: 100%; object-fit: cover; }
	.caption { flex: none; max-height: 30%; margin: 0; padding: 14px 16px; overflow-y: auto; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); white-space: pre-wrap; overflow-wrap: anywhere; }

	.feedback { display: flex; flex: 1; flex-direction: column; min-height: 0; outline: none; }
	.feedback header { display: flex; flex: none; align-items: baseline; justify-content: space-between; gap: 12px; padding: 14px 16px 8px; }
	.feedback h3 { flex: none; margin: 0; font: var(--w-t-label); }
	.quiet { color: var(--w-mute); font: var(--w-t-small); }
	.quiet { margin: 0; padding: 4px 16px; }
	.quiet--hidden { padding-block: 14px; }
	.fault { padding: 0 16px 8px; }
	.notes { flex: 1; min-height: 0; overflow-y: auto; }
	.note { display: flex; align-items: flex-start; border-bottom: var(--w-bw) solid var(--w-line); }
	.note:is(:hover, .active) { background: var(--w-raise); }
	.note--leaving { opacity: 0.45; }
	.note__delete { margin: 4px 8px 4px 0; }
	.said { display: flex; flex: 1; gap: 10px; min-width: 0; margin: 0; padding: 10px 16px; border: 0; background: none; color: var(--w-text); text-align: start; cursor: pointer; }
	.said:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.said__n { flex: none; min-width: 16px; padding-top: 1px; color: var(--w-sig); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.said__words { display: grid; gap: 2px; min-width: 0; }
	.lightbox-feedback-comment { font: var(--w-t-ui); overflow-wrap: anywhere; white-space: pre-wrap; }
	.said__by { color: var(--w-faint); font: var(--w-t-micro); }
	.said__by b { color: var(--ink, var(--w-mute)); font: var(--w-t-caption); }
	.compose { display: flex; flex: none; align-items: flex-end; gap: 8px; padding: 12px 16px calc(12px + env(safe-area-inset-bottom)); border-top: var(--w-bw) solid var(--w-line); }
	.compose textarea { min-height: 52px; font: var(--w-t-ui); }
	.compose button { min-width: 44px; }

	@media (max-width: 800px) {
		.step { top: auto; bottom: 12px; translate: none; }
	}
</style>
