<!--
	The files waiting in the composer, before they are sent: one row per file, then the options
	that apply to the whole upload. The card has no send action of its own: the composer's send
	key (or Enter) sends the files with whatever is typed as their caption, through the same
	checks as any message.

	- A row reads like the sent attachment will (§7.19): a 48px square (the picture, a play key for
	  audio and video, or the drawn page with its extension), the name, then "PDF · 277.6 KB".
	  Whatever the browser cannot draw or play falls back to the drawn page.
	- Every control is always on screen, so nothing depends on hovering: a touch screen and a
	  keyboard reach the same things a mouse does.
	- The rules live in styles/components/chat-upload.css, every one under .file-gallery (the card).
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
	import Switch from '../ui/Switch.svelte';
	import { fileExtLabel } from '../message/messageItemUtils';
	import { stagedFileKind, stagedFileMeta, stagedTotalSize } from './stagedFiles';
	import type { FilePreview } from './types';

	export let filePreviews: FilePreview[] = [];
	export let markAsSpoiler = false;
	export let spoilerLocked = false;
	export let albumEligibleSelection = false;
	export let createAlbumFromUpload = false;
	export let uploadAlbumName = '';
	export let suggestedAlbumName = '';
	export let onAlbumUploadToggle: (checked: boolean) => void;
	/** Somebody goes for the choice of an album. A draft that waited in its room comes back without the list. */
	export let onAlbumsWanted: () => void = () => {};
	export let onCancelUpload: () => void;
	export let onRemoveFile: (file: File) => void;
	export let albums: { id: number; name: string }[] = [];
	/** The album the files go into. Null for a new one. */
	export let album: { id: number; name: string } | null = null;

	let list: HTMLUListElement | undefined;
	/** The one file being played. Keyed by the File, so removing a row never hands it to a neighbour. */
	let playing: File | null = null;
	/** Previews the browser could not draw or play; these rows show the drawn page instead. */
	let failed = new Set<File>();
	const players = new Map<File, HTMLMediaElement>();

	$: count = filePreviews.length;
	$: countLabel = count === 1
		? $_('chat.upload.files_selected_one', { values: { count } })
		: $_('chat.upload.files_selected_many', { values: { count } });
	$: totalSize = stagedTotalSize(filePreviews.map((entry) => entry.file));
	$: spoilerLabel = spoilerLocked ? $_('file_upload_preview.spoiler_channel') : $_('chat.upload.mark_spoiler');

	function markFailed(file: File): void {
		if (failed.has(file)) return;
		failed = new Set(failed).add(file);
		if (playing === file) playing = null;
	}

	/** Keeps a row's media element reachable by its file, and stops it when the row goes. */
	function player(node: HTMLMediaElement, file: File) {
		players.set(file, node);
		const stopped = () => {
			if (playing === file) playing = null;
		};
		const broken = () => markFailed(file);
		node.addEventListener('pause', stopped);
		node.addEventListener('ended', stopped);
		node.addEventListener('error', broken);
		return {
			destroy() {
				node.removeEventListener('pause', stopped);
				node.removeEventListener('ended', stopped);
				node.removeEventListener('error', broken);
				node.pause();
				if (players.get(file) === node) players.delete(file);
				stopped();
			}
		};
	}

	async function togglePlay(file: File): Promise<void> {
		const node = players.get(file);
		if (!node) return;
		if (playing === file) {
			node.pause();
			return;
		}
		if (playing) players.get(playing)?.pause();
		playing = file;
		try {
			await node.play();
		} catch {
			if (playing === file) playing = null;
		}
	}

	/** Removing a row keeps the keyboard where it was: on the row that took its place. */
	async function removeAt(index: number): Promise<void> {
		onRemoveFile(filePreviews[index].file);
		await tick();
		const keys = list?.querySelectorAll<HTMLButtonElement>('.staged-file__remove');
		if (keys?.length) keys[Math.min(index, keys.length - 1)].focus();
	}
</script>

<div class="file-gallery" role="group" aria-label={countLabel}>
	<div class="staged-head">
		<span class="staged-head__count">{countLabel}</span>
		{#if totalSize}<span aria-hidden="true">·</span><span class="staged-head__total">{totalSize}</span>{/if}
		{#if count > 1}
			<button type="button" class="w-btn w-btn--sm w-btn--quiet staged-head__clear" on:click={onCancelUpload}>
				{$_('file_upload_preview.remove_all')}
			</button>
		{/if}
	</div>
	<ul class="staged-list" bind:this={list}>
		{#each filePreviews as { file, preview }, index (preview || file)}
			{@const kind = stagedFileKind(file, Boolean(preview), failed.has(file))}
			<li class="staged-file">
				{#if kind === 'image'}
					<span class="staged-file__thumb">
						<img src={preview} alt="" draggable="false" on:error={() => markFailed(file)} />
					</span>
				{:else if kind === 'video' || kind === 'audio'}
					<button
						type="button"
						class="staged-file__thumb staged-file__thumb--play"
						aria-label={playing === file
							? $_('file_upload_preview.pause_file', { values: { name: file.name } })
							: $_('file_upload_preview.play_file', { values: { name: file.name } })}
						on:click={() => void togglePlay(file)}
					>
						{#if kind === 'video'}
							<!-- A local preview of the sender's own file: there is no caption track to offer. -->
							<!-- svelte-ignore a11y_media_has_caption -->
							<video src={preview} playsinline preload="metadata" use:player={file}></video>
						{:else}
							<audio src={preview} preload="metadata" use:player={file}></audio>
						{/if}
						<span class="staged-file__play" class:staged-file__play--over={kind === 'video'}>
							<Icon name={playing === file ? 'pause' : 'play'} size={kind === 'video' ? 14 : 18} />
						</span>
					</button>
				{:else}
					<span class="staged-file__thumb">
						<span class="file-glyph" aria-hidden="true">
							<Icon name="file" size={30} stroke={1.5} />
							<span class="file-glyph__ext">{fileExtLabel(file.name)}</span>
						</span>
					</span>
				{/if}
				<span class="staged-file__text">
					<span class="staged-file__name" title={file.name}>{file.name}</span>
					<span class="staged-file__meta">{stagedFileMeta(file)}</span>
				</span>
				<button
					type="button"
					class="w-ibtn w-ibtn--sm staged-file__remove"
					aria-label={$_('file_upload_preview.remove_file', { values: { name: file.name } })}
					title={$_('file_upload_preview.remove_file', { values: { name: file.name } })}
					on:click={() => void removeAt(index)}
				>
					<Icon name="x" size={16} />
				</button>
			</li>
		{/each}
	</ul>
	<div class="staged-foot">
		{#if albumEligibleSelection}
			<div class="staged-album">
				<label class="staged-option">
					<Switch checked={createAlbumFromUpload} label={$_('file_upload_preview.album_toggle')} onchange={onAlbumUploadToggle} />
					<span>{$_('file_upload_preview.album_toggle')}</span>
				</label>
				{#if createAlbumFromUpload}
					<!-- svelte-ignore a11y_no_static_element_interactions (only loads the list of albums) -->
					<div class="staged-album__fields" on:pointerenter={onAlbumsWanted} on:focusin={onAlbumsWanted}>
						{#if albums.length > 0}
							<label class="staged-field">
								<span>{$_('context_menu.add_to_album')}</span>
								<select
									class="w-field w-field--chrome"
									value={album?.id ?? 0}
									on:change={(event) => (album = albums.find(({ id }) => String(id) === event.currentTarget.value) ?? null)}
								>
									<option value={0}>{$_('file_upload_preview.create_album_opt')}</option>
									{#each albums as { id, name } (id)}
										<option value={id}>{name}</option>
									{/each}
								</select>
							</label>
						{/if}
						{#if !album}
							<label class="staged-field">
								<span>{$_('file_upload_preview.album_name')}</span>
								<input class="w-field w-field--chrome" type="text" bind:value={uploadAlbumName} placeholder={suggestedAlbumName} maxlength="80" />
							</label>
						{/if}
						<p class="staged-album__hint">
							{album ? $_('file_upload_preview.files_added') : $_('file_upload_preview.name_shows')}
						</p>
					</div>
				{/if}
			</div>
		{/if}
		<label class="staged-option" class:staged-option--locked={spoilerLocked} title={$_('chat.upload.spoiler_hint')}>
			<Switch bind:checked={markAsSpoiler} disabled={spoilerLocked} label={spoilerLabel} />
			<span>{spoilerLabel}</span>
		</label>
	</div>
</div>
