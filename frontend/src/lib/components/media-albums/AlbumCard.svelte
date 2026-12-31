<script lang="ts">
	import { _, dateLocale } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import SpoilerCover from '../ui/SpoilerCover.svelte';
	import { formatTimestamp, isVideoAlbumItem, listedAlbumPicture, resolveAlbumAssetUrl } from './mediaAlbumHelpers';
	import type { MediaAlbum, MediaAlbumItem } from '$lib/api';

	export let album: MediaAlbum;
	export let selected = false;
	export let uploading = false;
	export let previewItems: MediaAlbumItem[] = [];
	export let covered: (item: MediaAlbumItem) => boolean = () => false;
	export let canAdd = false;
	export let canDelete = false;

	/** The whole album, or one of the pictures on its cover. */
	export let onOpen: (item?: MediaAlbumItem) => void = () => {};
	export let onContextMenu: (event: MouseEvent, opener: HTMLElement) => void = () => {};
	export let onAdd: () => void = () => {};
	export let onDelete: () => void = () => {};

	let name: HTMLButtonElement;
</script>

<!-- The name is the button for the whole card (its ::after lies over it); what lies above that has its own. -->
<li class="album-card" class:selected aria-busy={uploading} on:contextmenu|preventDefault={(event) => onContextMenu(event, name)}>
	<div class="album-card-preview-row">
		{#each previewItems as item, index (item.id)}
			<button type="button" class="album-card-preview" aria-label={$_('ac.open_preview', { values: { name: album.name, index: index + 1 } })} on:click={() => onOpen(item)}>
				<SpoilerCover on={covered(item)} small>
					{#if isVideoAlbumItem(item)}
						<video muted playsinline preload="metadata"><source src={resolveAlbumAssetUrl(item.attachmentUrl)} type={item.attachmentMime || undefined} /></video>
					{:else}
						<img src={listedAlbumPicture(item)} alt="" loading="lazy" decoding="async" />
					{/if}
				</SpoilerCover>
			</button>
		{:else}
			<div class="album-card-placeholder">{$_(uploading ? 'ac.uploading_into' : album.itemCount > 0 ? 'ac.open_gallery' : canAdd ? 'ac.click_first' : 'media_albums.no_items')}</div>
		{/each}
	</div>
	<div class="album-name-row">
		<div class="album-name-stack">
			<button bind:this={name} type="button" class="album-name" aria-current={selected || undefined} title={album.name} on:click={() => onOpen()}>{album.name}</button>
			{#if uploading}<span class="album-row-status">{$_('media_albums.uploading')}</span>{/if}
		</div>
		<div class="album-card-actions">
			{#if album.isFeatured}<span class="featured-badge">{$_('ac.featured')}</span>{/if}
			{#if canAdd}
				<button type="button" class="w-ibtn w-ibtn--sm" title={$_('album_header.add_file')} aria-label={$_('ac.add_file_to', { values: { name: album.name } })} on:click={onAdd}><Icon name="plus" size={16} /></button>
			{/if}
			{#if canDelete}
				<button type="button" class="w-ibtn w-ibtn--sm" title={$_('media_albums.delete_album')} aria-label={$_('ac.delete_name', { values: { name: album.name } })} on:click={onDelete}><Icon name="trash" size={16} /></button>
			{/if}
		</div>
	</div>
	<div class="album-meta">
		<span>{$_('message_content.album_items_count', { values: { count: album.itemCount } })}</span>
		<span>{album.updatedAt > 0 ? $_('ac.updated_at', { values: { time: formatTimestamp(album.updatedAt, $dateLocale) } }) : $_('ac.recent')}</span>
	</div>
</li>
