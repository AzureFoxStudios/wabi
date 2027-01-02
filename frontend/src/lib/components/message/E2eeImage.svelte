<script lang="ts">
	import { localFileUrl, revokeLocalFileUrl } from '$lib/fileLinks/localFiles';
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { dropDecrypted, keepDecrypted, keptDecrypted, mediaCopiesForgotten } from '$lib/fileLinks/mediaCopies';
	import { onDestroy } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { decryptAttachmentBlob } from '$lib/e2ee';
	import { _ } from '$lib/i18n';
	import { toast } from '$lib/toast';
	import { holdPhotoSpace, photoBox, whenNear, withPhotoSize } from './photoSpace';
	import { loadCopy, loadQuietly } from './quietPhotos';
	import { smallUrl } from '$lib/fileLinks/uploadLinks';
	import type { AttachmentEncryptionMeta, SmallCopyMeta } from '../../../../../packages/wabi-protocol/src';

	/**
	 * Image from an E2EE room, decrypted in the browser for display: the
	 * server only ever holds ciphertext and the room key never leaves the
	 * client. It starts when the picture comes near the screen, shows a
	 * loading state while the file downloads + decrypts, and falls back to an
	 * honest "can't decrypt" card when the key or the metadata is unavailable
	 * on this device. A photo with a small copy shows that one, and is itself
	 * loaded behind it. Opening it never asks the server for anything, so that
	 * whoever runs the server cannot tell who opens which photo (`quietPhotos.ts`).
	 */
	export let channelId: string;
	export let url: string;
	export let encryption: AttachmentEncryptionMeta;
	export let small: SmallCopyMeta | null | undefined = undefined;
	/** Its name, or a word in its place while it is covered. */
	export let alt = '';
	export let imgClass = '';
	/** The name of its cover, for a picture that is a spoiler. */
	export let covers: string | undefined = undefined;
	export let title: string | undefined = undefined;
	/**
	 * `photo` gives the address of the photo itself, which may still be on its way; null when it is
	 * not wanted any more.
	 */
	export let onActivate: (photo: () => Promise<string | null>) => void = () => {};
	export let onContextMenu: ((event: MouseEvent) => void) | undefined = undefined;

	let objectUrl = '';
	/** What is shown is the small copy. */
	let isSmall = false;
	/** The photo itself, once it is there. */
	let photoObjectUrl = '';
	/** Ends when the photo is there, or did not come at the first try. */
	let behind: Promise<unknown> = Promise.resolve();
	let opening = false;
	let failed = false;
	let disposed = false;
	let generation = 0;
	let loadedKey = '';
	/** Close enough to the screen to be loaded; stays so. */
	let near = false;

	onDestroy(() => {
		disposed = true;
		generation += 1;
		forget();
	});

	function forget(): void {
		for (const address of [objectUrl, photoObjectUrl]) if (address) revokeLocalFileUrl(address);
		objectUrl = photoObjectUrl = '';
	}

	// Key on primitive fields only: message updates (edits, reactions) replace
	// the message object, and an object-identity dependency would re-decrypt
	// on every one of them.
	$: decKey =
		channelId && encryption
			? `${channelId}|${url}|${encryption.fileId || ''}|${encryption.iv}|${encryption.epoch ?? ''}`
			: '';
	$: if (near && decKey && decKey !== loadedKey) void load(decKey);
	// In a gallery the tile has its size already.
	$: box = imgClass.includes('inline-image') ? photoBox(withPhotoSize(url, small)) : null;

	/** The decrypted bytes at `address`. The server is asked each time whether the file may still be opened. */
	async function read(key: string, address: string, meta: AttachmentEncryptionMeta, init: RequestInit = {}): Promise<Blob> {
		const forgotten = mediaCopiesForgotten();
		// Decrypted before in this window: the server only says yes or no, without sending the file.
		// `url` is the plain address, so a new link changes nothing.
		const kept = keptDecrypted(key);
		const response = await fetchUpload(address, kept ? { method: 'HEAD' } : init);
		if (!response.ok) {
			dropDecrypted(key);
			throw Object.assign(new Error(`fetch failed with ${response.status}`), { final: [401, 403, 404, 410].includes(response.status) });
		}
		if (kept) return kept;
		const sealed = await response.blob();
		const plain = await decryptAttachmentBlob(channelId, sealed, meta).catch((error) => { throw Object.assign(new Error('decrypt failed', { cause: error }), { final: true }); });
		keepDecrypted(key, url, plain, forgotten);
		return plain;
	}

	/** The small copy, or nothing when it does not open: then the photo itself says why, or is shown. */
	async function readSmall(key: string): Promise<Blob | null> {
		if (!small?.encryption) return null;
		try {
			const { encryption: meta } = small;
			return await loadCopy(() => read(`${key}|small`, smallUrl(url), meta));
		} catch (error) {
			console.warn('The small copy of an encrypted photo did not open:', error);
			return null;
		}
	}

	async function load(key: string): Promise<void> {
		const myGeneration = ++generation;
		const stale = () => disposed || myGeneration !== generation;
		try {
			const copy = await readSmall(key);
			if (stale()) return;
			const plain = copy ?? await read(key, url, encryption);
			if (stale()) return;
			loadedKey = key;
			failed = false;
			forget();
			isSmall = Boolean(copy);
			objectUrl = localFileUrl(plain);
			if (isSmall) behind = loadQuietly(() => loadPhoto(key, stale), () => !stale());
		} catch (error) {
			if (stale()) return;
			loadedKey = key; // Cache the failure so we never spin on retries.
			failed = true;
			console.error('E2EE image decrypt failed:', error);
		}
	}

	async function loadPhoto(key: string, stale: () => boolean): Promise<boolean | null> {
		try {
			const plain = await read(key, url, encryption, { priority: 'low' });
			if (!stale()) photoObjectUrl = localFileUrl(plain);
			return true;
		} catch (error) {
			console.error('E2EE photo did not open; its small copy is shown:', error);
			return (error as { final?: boolean }).final ? null : false;
		}
	}

	/**
	 * It waits for its turn like every other photo: hurrying it, or asking again, would tell that it was opened.
	 * When it did not come, its small copy opens, and the person hears that this is not the photo.
	 */
	async function photo(): Promise<string | null> {
		if (!isSmall || photoObjectUrl) return photoObjectUrl || objectUrl;
		if (opening) return null;
		const myGeneration = generation;
		opening = true;
		await behind;
		opening = false;
		if (disposed || myGeneration !== generation) return null;
		if (!photoObjectUrl) toast($_('messages.media.small_copy_only'));
		return photoObjectUrl || objectUrl;
	}

	function handleClick(event: MouseEvent) {
		if (event.button !== 0 || failed || !objectUrl) return;
		onActivate(photo);
	}
</script>

{#if objectUrl}
	<!-- svelte-ignore a11y-click-events-have-key-events -->
	<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
	<img
		decoding="async"
		use:holdPhotoSpace={box ? url : ''}
		src={objectUrl}
		{alt}
		class={imgClass}
		class:opening
		aria-busy={opening}
		data-spoiler={covers ? 'true' : 'false'}
		data-covers={covers}
		{title}
		on:click={handleClick}
		on:contextmenu={onContextMenu}
	/>
{:else if failed}
	<div class="e2ee-fallback" role="status">
		<Icon name="lock" />
		<span>{alt || $_('messages.encrypted')}</span>
		<small>{$_('messages.encrypted')} · {$_('messages.errors.decrypt_failed')}</small>
	</div>
{:else}
	<div
		class="e2ee-loading w-skel"
		aria-hidden="true"
		style:width={box?.known ? box.width : null}
		style:aspect-ratio={box?.known ? box['aspect-ratio'] : null}
		style:height={box?.known ? 'auto' : null}
		style:min-height={box?.known ? '0' : null}
		use:whenNear={() => (near = true)}
	></div>
{/if}

<style>
	.opening {
		cursor: progress;
		opacity: 0.7;
	}
	.e2ee-loading,
	.e2ee-fallback {
		width: 100%;
		min-height: 96px;
		border-radius: var(--radius-md);
	}
	.e2ee-fallback {
		display: grid;
		place-content: center;
		justify-items: center;
		gap: 4px;
		box-sizing: border-box;
		padding: 16px;
		border: var(--w-bw) solid var(--w-line);
		background: var(--w-sink);
		color: var(--w-mute);
		font: var(--w-t-small);
		text-align: center;
		overflow-wrap: anywhere;
	}
	.e2ee-fallback small {
		font: var(--w-t-caption);
	}
</style>
