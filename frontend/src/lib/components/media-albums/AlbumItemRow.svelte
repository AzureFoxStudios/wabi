<script lang="ts">
	import { albumItemKind, formatBytes, formatTimestamp, isImageAlbumItem, isVideoAlbumItem, listedAlbumPicture, resolveAlbumAssetUrl } from './mediaAlbumHelpers';
	import { _, dateLocale } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import SpoilerCover from '../ui/SpoilerCover.svelte';
	import type { MediaAlbumItem } from '$lib/api';

	export let item: MediaAlbumItem;
	export let dragging = false;
	export let canDrag = false;
	export let deleting = false;
	/** Still under its spoiler cover for this person. */
	export let covered = false;

	export let onOpen: () => void = () => {};
	/** Its menu: under the three dots, or where the right-click was. */
	export let onMenu: (event: MouseEvent, opener: HTMLElement) => void = () => {};
	export let onUncover: () => void = () => {};
	export let onDragStart: () => void = () => {};
	export let onDragEnd: () => void = () => {};
	export let onDrop: () => void = () => {};

	let dots: HTMLButtonElement;
	$: kind = albumItemKind(item);
	$: kindLabel = kind.key ? $_(kind.key) : kind.name;
</script>

<div
	class="item-row"
	class:dragging
	class:deleting
	role="listitem"
	aria-busy={deleting}
	draggable={canDrag}
	on:dragstart={onDragStart}
	on:dragend={onDragEnd}
	on:contextmenu|preventDefault={(event) => onMenu(event, dots)}
	on:dragover|preventDefault
	on:drop|preventDefault={onDrop}
>
	{#if isImageAlbumItem(item) || isVideoAlbumItem(item)}
		<button
			type="button"
			class="item-preview"
			title={covered ? $_('gallery.show_spoiler') : item.attachmentName}
			aria-label={covered ? $_('gallery.show_spoiler') : $_('gallery.open_work', { values: { name: item.attachmentName } })}
			on:click={onOpen}
		>
			<SpoilerCover on={covered} small>
			{#if isImageAlbumItem(item)}
				<img src={listedAlbumPicture(item)} alt={covered ? '' : item.attachmentName} loading="lazy" decoding="async" />
			{:else}
				<video muted playsinline preload="metadata"><source src={resolveAlbumAssetUrl(item.attachmentUrl)} type={item.attachmentMime || undefined} /></video>
			{/if}
			</SpoilerCover>
		</button>
	{:else if covered}
		<button type="button" class="item-preview" title={$_('gallery.show_spoiler')} aria-label={$_('gallery.show_spoiler')} on:click={onUncover}><SpoilerCover on small><span></span></SpoilerCover></button>
	{:else}
		<a class="item-preview" href={resolveAlbumAssetUrl(item.attachmentUrl)} target="_blank" rel="noreferrer" title={item.attachmentName}>
			<div class="item-preview-fallback">{kindLabel}</div>
		</a>
	{/if}
	<div class="item-main">
		{#if covered}
			<button type="button" class="item-hidden" title={$_('gallery.show_spoiler')} on:click={onUncover}>{$_('gallery.spoiler')}</button>
		{:else}
			<a href={resolveAlbumAssetUrl(item.attachmentUrl)} target="_blank" rel="noreferrer">{item.attachmentName}</a>
		{/if}
		<div class="item-kind-pill">{kindLabel}</div>
		{#if item.caption && !covered}
			<div class="item-caption">{item.caption}</div>
		{/if}
	</div>
	<div class="item-meta">
		{#if item.attachmentSize !== null}
			<div>{formatBytes(item.attachmentSize)}</div>
		{/if}
		<div>{formatTimestamp(item.uploadedAt, $dateLocale)}</div>
	</div>
	<button
		bind:this={dots}
		type="button"
		class="w-ibtn item-more"
		aria-haspopup="menu"
		aria-label={$_('gallery.work_actions', { values: { name: covered ? $_('gallery.spoiler') : item.attachmentName } })}
		title={$_('messages.viewer.more_actions')}
		on:click={(event) => onMenu(event, dots)}
	><Icon name="more" /></button>
</div>
