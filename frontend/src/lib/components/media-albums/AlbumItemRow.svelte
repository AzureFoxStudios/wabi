<script lang="ts">
	import {
		albumItemKindLabel,
		formatTimestamp,
		isImageAlbumItem,
		isVideoAlbumItem,
		resolveAlbumAssetUrl
	} from './mediaAlbumHelpers';
	import { formatBytes as fmtBytes } from './mediaAlbumHelpers';
	import { _ } from '$lib/i18n';
	import SpoilerCover from '../ui/SpoilerCover.svelte';
	import type { MediaAlbum, MediaAlbumItem } from '$lib/api';

	export let item: MediaAlbumItem;
	export let album: MediaAlbum | null = null;
	export let dragging: boolean = false;
	export let canDrag: boolean = false;
	export let deletingItemId: number | null = null;
	export let canDeleteItem: (item: MediaAlbumItem, album: MediaAlbum | null) => boolean = () => false;

	export let onOpen: (item: MediaAlbumItem) => void = () => {};
	export let onDelete: (itemId: number) => void = () => {};
	/** Still under its spoiler cover for this person. */
	export let covered = false;
	export let onUncover: () => void = () => {};
	export let onSpoiler: (item: MediaAlbumItem) => void = () => {};
	export let onDragStart: () => void = () => {};
	export let onDragEnd: () => void = () => {};
	export let onDrop: () => void = () => {};
</script>

<div
	class="item-row"
	class:dragging
	role="listitem"
	draggable={canDrag}
	on:dragstart={onDragStart}
	on:dragend={onDragEnd}
	on:dragover|preventDefault
	on:drop|preventDefault={onDrop}
>
	{#if isImageAlbumItem(item) || isVideoAlbumItem(item)}
		<button
			type="button"
			class="item-preview"
			title={covered ? $_('gallery.show_spoiler') : item.attachmentName}
			aria-label={covered ? $_('gallery.show_spoiler') : `Open ${item.attachmentName}`}
			on:click={() => onOpen(item)}
		>
			<SpoilerCover on={covered} small>
			{#if isImageAlbumItem(item)}
				<img
					src={resolveAlbumAssetUrl(item.attachmentUrl)}
					alt={covered ? '' : item.attachmentName}
					loading="lazy"
					decoding="async"
				/>
			{:else}
				<video muted playsinline preload="metadata">
					<source
						src={resolveAlbumAssetUrl(item.attachmentUrl)}
						type={item.attachmentMime || undefined}
					/>
				</video>
			{/if}
			</SpoilerCover>
		</button>
	{:else if covered}
		<button type="button" class="item-preview" title={$_('gallery.show_spoiler')} aria-label={$_('gallery.show_spoiler')} on:click={onUncover}><SpoilerCover on small><span></span></SpoilerCover></button>
	{:else}
		<a
			class="item-preview"
			href={resolveAlbumAssetUrl(item.attachmentUrl)}
			target="_blank"
			rel="noreferrer"
			title={item.attachmentName}
		>
			<div class="item-preview-fallback">{albumItemKindLabel(item)}</div>
		</a>
	{/if}
	<div class="item-main">
		{#if covered}
			<button type="button" class="item-hidden" title={$_('gallery.show_spoiler')} on:click={onUncover}>{$_('gallery.spoiler')}</button>
		{:else}
			<a href={resolveAlbumAssetUrl(item.attachmentUrl)} target="_blank" rel="noreferrer">{item.attachmentName}</a>
		{/if}
		<div class="item-kind-pill">{albumItemKindLabel(item)}</div>
		{#if item.caption && !covered}
			<div class="item-caption">{item.caption}</div>
		{/if}
	</div>
	<div class="item-meta">
		{#if item.attachmentSize !== null}
			<div>{(item.attachmentSize / 1024 / 1024).toFixed(2)} MB</div>
		{/if}
		<div>{formatTimestamp(item.uploadedAt)}</div>
		{#if canDeleteItem(item, album)}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => onSpoiler(item)}>{$_(item.spoiler ? 'gallery.unmark_spoiler' : 'gallery.mark_spoiler')}</button>
		{/if}
		<button
			type="button"
			class="w-btn w-btn--quiet w-btn--sm"
			on:click={() => onDelete(item.id)}
			disabled={deletingItemId !== null || !canDeleteItem(item, album)}
			title="Delete item from album"
		>
			{deletingItemId === item.id ? 'Deleting...' : 'Delete'}
		</button>
	</div>
</div>
