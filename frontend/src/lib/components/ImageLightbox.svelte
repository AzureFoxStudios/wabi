<script lang="ts">
	import { untrack } from 'svelte';
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { bytesAt } from '$lib/fileLinks/localFiles';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { hasShareSheet, shareOutAndSay } from '$lib/share/shareOut';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { toast } from '$lib/toast';
	import { buildReverseImageSearchUrl, staysOnDevice, getReverseImageSearchProvider } from '$lib/imageUtilities';
	import { createPictureZoom } from '$lib/zoom/pictureZoom';
	import MediaViewer from './message/MediaViewer.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import PhotoInSteps from './ui/PhotoInSteps.svelte';
	import PhotoProgress from './ui/PhotoProgress.svelte';
	import ZoomButtons from './ui/ZoomButtons.svelte';

	interface Props {
		imageUrl?: string | null;
		gallery?: string[];
		/** The name a picture was shared under; its address only holds a storage id. */
		nameOf?: (url: string) => string | null | undefined;
		/** The address of its small copy, for a picture that has one: that is there at once. */
		smallOf?: (url: string) => string | null | undefined;
		/** How large its file is, in bytes, where somebody knows. */
		weightOf?: (url: string) => number | null | undefined;
		onClose?: () => void;
	}
	let { imageUrl = null, gallery = [], nameOf, smallOf, weightOf, onClose = () => {} }: Props = $props();

	const set = $derived(imageUrl ? (gallery.length > 0 ? gallery : [imageUrl]) : []);
	/** The picture on screen: the one that was opened, until the person moves along the set. Without a signed link, so it can be copied and shared. */
	let index = $derived(imageUrl ? Math.max(0, set.indexOf(imageUrl)) : 0);
	const shown = $derived(set[index] ? plainUploadUrl(set[index]) : null);

	/** Taken once for each picture: with a new address it would load again under the person's eyes. */
	const from = $derived.by(() => {
		const url = shown;
		return url ? untrack(() => {
			const copy = smallOf?.(url);
			return { small: shownUrl(copy ?? url), full: shownUrl(url), isCopy: !!copy };
		}) : null;
	});

	/** Looking closely at the picture on screen. The next one is whole again. */
	const zoom = createPictureZoom();
	/** How far the picture itself is, behind its small copy. */
	let stage = $state<'coming' | 'here' | 'failed'>('coming');
	let size = $state<{ width: number; height: number } | null>(null);
	let weighed = $state<number | null>(null);
	const bytes = $derived((shown && weightOf?.(shown)) || weighed);

	const name = $derived(shown ? nameOf?.(shown) || fileName(shown) : '');
	const facts = $derived([
		...(set.length > 1 ? [`${index + 1} / ${set.length}`] : []),
		...(size ? [`${size.width} × ${size.height}`] : []),
		...(bytes ? [formatBytes(bytes)] : [])
	]);

	$effect(() => {
		void shown;
		size = null;
		weighed = null;
	});
	/** Its size without asking for the file again: a line with one bar carries it once. Where nobody can say, none is shown. */
	function here(image: HTMLImageElement): void {
		if (!shown) return;
		size = image.naturalWidth ? { width: image.naturalWidth, height: image.naturalHeight } : null;
		if (weightOf?.(shown)) return;
		// A file on this device is measured here. The desktop app lets nobody fetch such an address.
		const load = performance.getEntriesByName(image.currentSrc).at(-1) as PerformanceResourceTiming | undefined;
		weighed = bytesAt(image.currentSrc)?.size || load?.decodedBodySize || null;
	}

	/** Only a press beside the picture closes: a drag that starts or ends there does not. */
	let pressedBeside: { x: number; y: number } | null = null;
	const beside = (event: MouseEvent) => event.target === event.currentTarget;
	const wandered = (event: MouseEvent) => !pressedBeside || Math.hypot(event.clientX - pressedBeside.x, event.clientY - pressedBeside.y) > 9;

	function fileName(url: string): string {
		try {
			return decodeURIComponent(new URL(url, window.location.origin).pathname.split('/').pop() || 'image');
		} catch {
			return 'image';
		}
	}
	function formatBytes(value: number): string {
		if (value < 1024) return `${value} B`;
		if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
		return value < 1024 ** 3 ? `${(value / 1024 ** 2).toFixed(1)} MB` : `${(value / 1024 ** 3).toFixed(2)} GB`;
	}

	function move(step: 1 | -1): void {
		if (set.length > 1) index = (index + step + set.length) % set.length;
	}
	/** Esc belongs to the viewer itself (modalFocus). */
	const KEYS: Record<string, () => void> = { ArrowLeft: () => move(-1), ArrowRight: () => move(1) };
	function onkeydown(event: KeyboardEvent): void {
		// An open menu has the keyboard, and browser shortcuts stay the browser's.
		if (!shown || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target as Element | null)?.closest?.('[role="menu"]')) return;
		if (zoom.key(event)) return event.preventDefault();
		const run = Object.prototype.hasOwnProperty.call(KEYS, event.key) ? KEYS[event.key] : null;
		if (!run) return;
		event.preventDefault();
		run();
	}

	const local = $derived(!shown || staysOnDevice(shown));
	async function copyLink(): Promise<void> {
		if (!shown || local || !navigator.clipboard) return;
		try {
			await navigator.clipboard.writeText(shown);
			toast($_('image_viewer.link_copied'));
		} catch (error) {
			console.warn('Failed to copy image link:', error);
			toast($_('image_viewer.copy_failed'), { tone: 'error' });
		}
	}
	/** Browsers put only PNG on the clipboard; any other picture is drawn as one first. */
	async function asPng(blob: Blob): Promise<Blob> {
		if (blob.type === 'image/png') return blob;
		const picture = await createImageBitmap(blob);
		const canvas = document.createElement('canvas');
		canvas.width = picture.width;
		canvas.height = picture.height;
		canvas.getContext('2d')!.drawImage(picture, 0, 0);
		picture.close();
		return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('No PNG'))), 'image/png'));
	}
	async function download(): Promise<void> {
		if (!shown) return;
		try {
			const response = await fetchUpload(shown);
			if (!response.ok) throw new Error(`Failed to fetch image (${response.status})`);
			const address = URL.createObjectURL(await response.blob());
			Object.assign(document.createElement('a'), { href: address, download: name }).click();
			setTimeout(() => URL.revokeObjectURL(address), 60_000);
		} catch (error) {
			console.warn('Failed to download image:', error);
			toast($_('image_viewer.download_failed'), { tone: 'error' });
		}
	}
	async function copyImage(): Promise<void> {
		if (!shown || !navigator.clipboard || typeof ClipboardItem === 'undefined') return copyLink();
		try {
			const response = await fetchUpload(shown);
			if (!response.ok) throw new Error(`Failed to fetch image (${response.status})`);
			await navigator.clipboard.write([new ClipboardItem({ 'image/png': await asPng(await response.blob()) })]);
			toast($_('image_viewer.image_copied'));
		} catch (error) {
			console.warn('Failed to copy image, falling back to link copy:', error);
			await copyLink();
		}
	}
	function reverseSearch(): void {
		if (shown && !local) window.open(buildReverseImageSearchUrl(shown, getReverseImageSearchProvider()), '_blank', 'noopener,noreferrer');
	}
	/** The picture itself, never its address: that is a file link of this server. */
	async function share(): Promise<void> {
		if (!shown || local) return;
		if (!hasShareSheet()) return copyLink();
		try {
			const response = await fetchUpload(shown);
			if (!response.ok) throw new Error(`Failed to fetch image (${response.status})`);
			const blob = await response.blob();
			await shareOutAndSay({ files: [new File([blob], name, { type: blob.type })] });
		} catch (error) {
			console.warn('Failed to share image:', error);
			toast($_('phone_share.file_failed'), { tone: 'error' });
		}
	}
</script>

<svelte:window {onkeydown} />

{#if shown && from}
	<MediaViewer {name} {facts} onclose={onClose}>
		{#snippet actions()}
			<ZoomButtons {zoom} />
			<span class="part" aria-hidden="true"></span>
			{#if !local}<button type="button" class="w-ibtn" aria-label={$_('messages.viewer.forward_share')} title={$_('messages.viewer.forward_share')} onclick={() => void share()}><Icon name="share" /></button>{/if}
			<!-- The app has no tab for something that exists only on this device. -->
			{#if !(local && isTauriRuntime())}<a class="w-ibtn" href={shownUrl(shown)} target="_blank" rel="noopener noreferrer" aria-label={$_('messages.viewer.open_new_tab')} title={$_('messages.viewer.open_new_tab')}><Icon name="externalLink" /></a>{/if}
			<Menu
				label={$_('messages.viewer.more_actions')}
				triggerLabel={$_('messages.viewer.more_actions')}
				align="end"
				items={[
					{ id: 'download', label: $_('files_ws.download'), icon: 'download', onSelect: () => void download() },
					...(local ? [] : [{ id: 'link', label: $_('messages.viewer.copy_image_link'), icon: 'link', onSelect: () => void copyLink() }] as const),
					{ id: 'image', label: $_('messages.viewer.copy_image'), icon: 'copy', onSelect: () => void copyImage() },
					...(local ? [] : [{ id: 'search', label: $_('messages.viewer.reverse_search'), icon: 'search', onSelect: reverseSearch }] as const)
				]}
			>
				<Icon name="more" />
			</Menu>
		{/snippet}
		<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events (Esc and the close button are the keyboard's way) -->
		<div
			class="stand"
			use:zoom.frame
			onpointerdown={(event) => (pressedBeside = beside(event) ? { x: event.clientX, y: event.clientY } : null)}
			onclick={(event) => { if (beside(event) && !wandered(event)) onClose(); }}
			ondragstart={(event) => event.preventDefault()}
		>
			{#key from}
				<div class="picture" use:zoom.picture={from}><PhotoInSteps small={from.small} full={from.full} isCopy={from.isCopy} alt={name} bind:stage onhere={here} /></div>
			{/key}
		</div>
		<PhotoProgress bind:stage />
		{#if set.length > 1}
			<button type="button" class="w-ibtn step step--back" aria-label={$_('messages.viewer.previous')} title={$_('messages.viewer.previous')} onclick={() => move(-1)}><Icon name="chevLeft" /></button>
			<button type="button" class="w-ibtn step step--on" aria-label={$_('messages.viewer.next')} title={$_('messages.viewer.next')} onclick={() => move(1)}><Icon name="chevRight" /></button>
		{/if}
	</MediaViewer>
{/if}

<style>
	/* What is close up reaches the edges of the ground around it. */
	.stand {
		display: grid;
		place-items: center;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
		container-type: size;
	}
	.stand:global([data-close-up]) {
		cursor: grab;
	}
	.stand:global([data-close-up]):active {
		cursor: grabbing;
	}
	.picture {
		-webkit-user-select: none;
		user-select: none;
	}
	.part {
		width: var(--w-bw);
		height: 20px;
		margin-inline: 8px;
		background: var(--w-line);
	}
	.step {
		position: absolute;
		top: 50%;
		width: 44px;
		height: 44px;
		border: var(--w-bw) solid var(--w-line-strong);
		background: var(--w-bg);
		translate: 0 -50%;
	}
	.step--back {
		left: 16px;
	}
	.step--on {
		right: 16px;
	}
	@media (max-width: 640px) {
		.part {
			display: none;
		}
	}
</style>
