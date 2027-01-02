<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import type { MediaAlbum } from '$lib/api';

	export let album: MediaAlbum;
	export let canAdd = false;
	export let canDelete = false;
	export let isDeleting = false;

	export let onDelete: () => void = () => {};
	export let onAddMedia: () => void = () => {};
</script>

<div class="items-header">
	<div class="items-header-title">
		<strong>{album.name}</strong>
		<span>
			{$_('message_content.album_items_count', { values: { count: album.itemCount } })}
			{#if album.isFeatured}
				&middot; {$_('album_header.featured')}
			{/if}
		</span>
	</div>
	<div class="items-header-actions">
		{#if canAdd}<button type="button" class="w-btn w-btn--primary" on:click={onAddMedia}><Icon name="plus" size={16} />{$_('album_header.add_file')}</button>{/if}
		{#if canDelete}<button type="button" class="w-btn w-btn--danger" on:click={onDelete} aria-busy={isDeleting} disabled={isDeleting}>{$_(isDeleting ? 'album_header.deleting' : 'album_header.delete_album')}</button>{/if}
	</div>
</div>
