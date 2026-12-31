<script lang="ts">
	import { _ } from '$lib/i18n';
	import { isConfirmOpen } from '$lib/confirm';
	import MediaViewer from '../message/MediaViewer.svelte';
	import ContextMenu, { type MenuAnchor, type MenuEntry } from '../context-menu/ContextMenu.svelte';
	import Icon from '../ui/Icon.svelte';
	import Menu from '../ui/Menu.svelte';
	import PhotoInSteps from '../ui/PhotoInSteps.svelte';
	import PhotoProgress from '../ui/PhotoProgress.svelte';
	import ZoomButtons from '../ui/ZoomButtons.svelte';
	import { createPictureZoom } from '$lib/zoom/pictureZoom';
	import SpoilerCover from '../ui/SpoilerCover.svelte';
	import type { MediaAlbumItem } from '$lib/api';
	import { isVideoAlbumItem, listedAlbumPicture, resolveAlbumAssetUrl } from './mediaAlbumHelpers';

	export let albumName = '';
	export let items: MediaAlbumItem[] = [];
	export let index = 0;
	/** False while only the pictures of the cover are here: nobody knows yet how many there are. */
	export let whole = true;
	/** Whether an item is still under its spoiler cover for this person, and what takes it off. */
	export let covered: (item: MediaAlbumItem) => boolean = () => false;
	export let onUncover: (item: MediaAlbumItem) => void = () => {};
	export let onStep: (item: MediaAlbumItem) => void = () => {};
	export let onClose: () => void = () => {};
	/** Absent for whoever may not add anything here. */
	export let onAddMedia: (() => void) | undefined = undefined;

	/** What can be done with an item: the same list as in the album, without Open. */
	export let itemActions: (item: MediaAlbumItem) => MenuEntry[] = () => [];

	$: item = items[index];
	$: hidden = covered(item);
	const zoom = createPictureZoom();
	$: canZoom = !hidden && !isVideoAlbumItem(item);
	/** How far the picture itself is, behind its small copy. */
	let stage: 'coming' | 'here' | 'failed' = 'coming';

	/** A right-click on the open item: the menu of the three dots, where the pointer is. */
	let menu: { id: number; x: number; y: number; under: MenuAnchor | null } | null = null;
	$: if (menu && menu.id !== item?.id) menu = null;
	function openMenu(event: MouseEvent): void {
		const { left, top, right, bottom } = (event.target as HTMLElement).getBoundingClientRect();
		// The keyboard's menu key can come without a place of its own.
		const atPointer = event.clientX > 0 || event.clientY > 0;
		menu = { id: item.id, x: event.clientX, y: event.clientY, under: atPointer ? null : { left, top, right, bottom } };
	}

	function step(by: number): void {
		if (items.length > 1) onStep(items[(index + by + items.length) % items.length]);
	}

	/** The arrows leaf, except in a clip's own controls and under whatever lies on top of the viewer. */
	function handleKeydown(event: KeyboardEvent): void {
		const at = event.target instanceof HTMLElement && event.target !== document.body ? event.target : null;
		if (event.defaultPrevented || isConfirmOpen() || (at && (!at.closest('.viewer') || at.closest('video')))) return;
		if (canZoom && zoom.key(event)) return event.preventDefault();
		if (event.key === 'ArrowLeft') step(-1);
		if (event.key === 'ArrowRight') step(1);
	}

	/** The strip follows the open picture. */
	function inSight(node: HTMLElement, open: boolean) {
		const show = (now: boolean) => { if (now) node.scrollIntoView({ block: 'nearest', inline: 'nearest' }); };
		show(open);
		return { update: show };
	}
</script>

<svelte:window on:keydown={handleKeydown} />

{#snippet picture(one: MediaAlbumItem)}
	{#if isVideoAlbumItem(one)}
		<video muted playsinline preload="metadata"><source src={resolveAlbumAssetUrl(one.attachmentUrl)} type={one.attachmentMime || undefined} /></video>
	{:else}
		<img src={listedAlbumPicture(one)} alt="" loading="lazy" decoding="async" />
	{/if}
{/snippet}

<MediaViewer
	name={hidden ? $_('gallery.spoiler') : item.attachmentName}
	facts={[albumName, whole && items.length > 1 ? `${index + 1} / ${items.length}` : ''].filter(Boolean)}
	onclose={onClose}
>
	{#snippet actions()}
		{#if canZoom}<ZoomButtons {zoom} />{/if}
		{#if onAddMedia}<button type="button" class="w-btn w-btn--quiet" on:click={onAddMedia}>{$_('chat.compose.add_media')}</button>{/if}
		<Menu label={$_('messages.viewer.more_actions')} triggerLabel={$_('messages.viewer.more_actions')} align="end" items={itemActions(item)}><Icon name="more" /></Menu>
	{/snippet}

	<div class="album">
		<div class="stand" use:zoom.frame role="group" on:contextmenu|preventDefault={openMenu}>
			{#key item.id}
				{#if hidden}
					<button type="button" class="lid" aria-label={$_('gallery.show_spoiler')} on:click={() => onUncover(item)}><SpoilerCover on hug>{@render picture(item)}</SpoilerCover></button>
				{:else if isVideoAlbumItem(item)}
					<video controls autoplay playsinline preload="metadata"><source src={resolveAlbumAssetUrl(item.attachmentUrl)} type={item.attachmentMime || undefined} /><track kind="captions" /></video>
				{:else}
					<div use:zoom.picture={item.id}><PhotoInSteps small={listedAlbumPicture(item)} full={resolveAlbumAssetUrl(item.attachmentUrl)} alt={item.attachmentName} bind:stage /></div>
				{/if}
			{/key}
			{#if canZoom}<PhotoProgress bind:stage />{/if}
			{#if items.length > 1}
				<button type="button" class="w-ibtn step step--back" on:click={() => step(-1)} aria-label={$_('album_viewer.prev_aria')} title={$_('album_viewer.prev_aria')}><Icon name="chevLeft" /></button>
				<button type="button" class="w-ibtn step step--on" on:click={() => step(1)} aria-label={$_('album_viewer.next_aria')} title={$_('album_viewer.next_aria')}><Icon name="chevRight" /></button>
			{/if}
		</div>
		{#if item.caption && !hidden}<p class="caption">{item.caption}</p>{/if}
		{#if items.length > 1}
			<div class="strip">
				{#each items as one, place (one.id)}
					{@const cover = covered(one)}
					<button type="button" class="thumb" aria-current={place === index || undefined} aria-label={cover ? $_('gallery.spoiler') : one.attachmentName} title={cover ? $_('gallery.spoiler') : one.attachmentName} use:inSight={place === index} on:click={() => onStep(one)}>
						<SpoilerCover on={cover} small>{@render picture(one)}</SpoilerCover>
					</button>
				{/each}
			</div>
		{/if}
	</div>
</MediaViewer>

<ContextMenu
	open={!!menu}
	x={menu?.x ?? 0}
	y={menu?.y ?? 0}
	anchor={menu?.under ?? null}
	items={itemActions(item)}
	ariaLabel={$_('messages.viewer.more_actions')}
	headerLabel={hidden ? $_('gallery.spoiler') : item.attachmentName}
	onClose={() => (menu = null)}
/>

<style>
	.album { display: grid; grid-template-rows: minmax(0, 1fr) auto auto; gap: 12px; width: 100%; height: 100%; min-width: 0; min-height: 0; }
	.stand { position: relative; display: grid; place-items: center; min-width: 0; min-height: 0; container-type: size; }
	.stand :is(img, video) { display: block; max-width: 100cqw; max-height: 100cqh; object-fit: contain; }
	/* Closer than the frame is wide: it stays off the words and the strip below. */
	.stand:global([data-close-up]) { overflow: hidden; cursor: grab; }
	.lid { max-width: 100%; max-height: 100%; margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-sm); background: none; cursor: pointer; }
	.step { position: absolute; top: 50%; width: 44px; height: 44px; border: var(--w-bw) solid var(--w-line-strong); background: var(--w-bg); translate: 0 -50%; }
	.step--back { left: 0; }
	.step--on { right: 0; }
	.caption { max-height: 20vh; margin: 0; overflow-y: auto; font: var(--w-t-ui); text-align: center; white-space: pre-wrap; overflow-wrap: anywhere; }
	/* The outline of the open one needs the room around it. */
	.strip { display: flex; gap: 6px; overflow-x: auto; padding: 4px; }
	.thumb { flex: none; width: 72px; height: 54px; margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-sm); background: var(--w-bg); cursor: pointer; }
	.thumb:first-child { margin-inline-start: auto; }
	.thumb:last-child { margin-inline-end: auto; }
	.thumb :global(:is(img, video)) { display: block; width: 100%; height: 100%; object-fit: cover; }
	.thumb:is([aria-current], :focus-visible) { outline: 2px solid var(--w-accent); outline-offset: 2px; }
</style>
