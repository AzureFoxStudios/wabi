<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import Switch from '../ui/Switch.svelte';
	import { formatBytes } from './mediaAlbumHelpers';

	/** The file that waits here until Upload is pressed. */
	export let file: File | null = null;
	export let caption = '';
	export let spoiler = false;
	export let isUploading = false;

	export let onPick: () => void = () => {};
	export let onUpload: () => void = () => {};
</script>

<div class="upload-local-item">
	<div class="upload-local-row">
		<button type="button" class="upload-local-pick" on:click={onPick}>
			<Icon name="upload" size={18} />
			<span class="upload-local-copy">
				<strong>{$_('aup.add_to_album')}</strong>
				<span>{file ? `${file.name} · ${formatBytes(file.size)}` : $_('aup.pick_file')}</span>
			</span>
		</button>
		<button type="button" class="w-btn" on:click={onUpload} aria-busy={isUploading} disabled={isUploading || !file}>
			{isUploading ? $_('message_content.uploading_ellipsis') : $_('aup.upload')}
		</button>
	</div>
	<input class="w-field" type="text" bind:value={caption} placeholder={$_('aup.caption_ph')} aria-label={$_('aup.caption_ph')} />
	<label class="upload-local-spoiler" title={$_('gallery.upload_spoiler_hint')}><Switch bind:checked={spoiler} label={$_('gallery.upload_spoiler')} /><span>{$_('gallery.upload_spoiler')}</span></label>
</div>
