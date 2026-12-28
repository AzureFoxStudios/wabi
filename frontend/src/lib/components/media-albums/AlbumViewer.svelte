<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import SpoilerCover from '../ui/SpoilerCover.svelte';
	import type { MediaAlbumItem } from '$lib/api';
	import { isVideoAlbumItem, resolveAlbumAssetUrl } from './mediaAlbumHelpers';

	export let albumName = '';
	export let albumId: number | null = null;
	export let items: MediaAlbumItem[] = [];
	export let index = 0;
	export let currentItem: MediaAlbumItem | null = null;
	/** Whether an item is still under its spoiler cover for this person, and what takes it off. */
	export let covered: (item: MediaAlbumItem) => boolean = () => false;
	export let onUncover: (item: MediaAlbumItem) => void = () => {};
	export let onClose: () => void = () => {};
	export let onAddMedia: (albumId: number) => void = () => {};

	function navigate(direction: 'prev' | 'next'): void {
		if (items.length <= 1) return;
		index = direction === 'prev'
			? (index - 1 + items.length) % items.length
			: (index + 1) % items.length;
	}
</script>

{#if currentItem}
	<div
		class="album-viewer-backdrop"
		role="button"
		tabindex="0"
		on:click={onClose}
		on:keydown={(event) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onClose();
			}
		}}
	>
		<div
			class="album-viewer-modal"
			role="dialog"
			aria-modal="true"
			aria-label={albumName}
			tabindex="-1"
			on:click|stopPropagation
			on:keydown|stopPropagation
		>
			<div class="album-viewer-header">
				<div class="album-viewer-copy">
					<strong>{albumName}</strong>
					<span>{index + 1} / {items.length} &middot; {covered(currentItem) ? $_('gallery.spoiler') : currentItem.attachmentName}</span>
				</div>
				<div class="album-viewer-actions">
					<a
						class="w-btn w-btn--quiet"
						href={resolveAlbumAssetUrl(currentItem.attachmentUrl)}
						target="_blank"
						rel="noopener noreferrer"
					>
						{$_('album_viewer.open_original')}
					</a>
					<button
						type="button"
						class="w-btn w-btn--quiet"
						on:click={() => albumId && onAddMedia(albumId)}
					>
						{$_('chat.compose.add_media')}
					</button>
					<button type="button" class="w-ibtn" on:click={onClose} aria-label={$_('album_viewer.close_aria')}>
						<Icon name="x" size={18} />
					</button>
				</div>
			</div>
			<div class="album-viewer-stage">
				{#key currentItem.id}
					{#if covered(currentItem)}
						{@const hidden = currentItem}
						<button type="button" class="album-viewer-hidden" aria-label={$_('gallery.show_spoiler')} on:click={() => onUncover(hidden)}>
							<SpoilerCover on hug>
								{#if isVideoAlbumItem(hidden)}<video muted playsinline preload="metadata" src={resolveAlbumAssetUrl(hidden.attachmentUrl)}></video>{:else}<img src={resolveAlbumAssetUrl(hidden.attachmentUrl)} alt="" />{/if}
							</SpoilerCover>
						</button>
					{:else if isVideoAlbumItem(currentItem)}
						<video controls autoplay playsinline preload="metadata">
							<source
								src={resolveAlbumAssetUrl(currentItem.attachmentUrl)}
								type={currentItem.attachmentMime || undefined}
							/>
						</video>
					{:else}
						<img
							src={resolveAlbumAssetUrl(currentItem.attachmentUrl)}
							alt={currentItem.attachmentName}
						/>
					{/if}
				{/key}
				{#if items.length > 1}
					<button type="button" class="album-viewer-nav album-viewer-nav-prev" on:click={() => navigate('prev')} aria-label={$_('album_viewer.prev_aria')}>
						<Icon name="chevLeft" size={20} />
					</button>
					<button type="button" class="album-viewer-nav album-viewer-nav-next" on:click={() => navigate('next')} aria-label={$_('album_viewer.next_aria')}>
						<Icon name="chevRight" size={20} />
					</button>
				{/if}
			</div>
			{#if currentItem.caption && !covered(currentItem)}
				<div class="album-viewer-caption">{currentItem.caption}</div>
			{/if}
			<div class="album-viewer-strip">
				{#each items as item, itemIndex}
					<button
						type="button"
						class="album-viewer-thumb"
						class:active={itemIndex === index}
						on:click={() => (index = itemIndex)}
						title={covered(item) ? $_('gallery.spoiler') : item.attachmentName}
					>
						<SpoilerCover on={covered(item)} small>
						{#if isVideoAlbumItem(item)}
							<video muted playsinline preload="metadata">
								<source
									src={resolveAlbumAssetUrl(item.attachmentUrl)}
									type={item.attachmentMime || undefined}
								/>
							</video>
						{:else}
							<img
								src={resolveAlbumAssetUrl(item.attachmentUrl)}
								alt={covered(item) ? '' : item.attachmentName}
								loading="lazy"
								decoding="async"
							/>
						{/if}
						</SpoilerCover>
					</button>
				{/each}
			</div>
		</div>
	</div>
{/if}
