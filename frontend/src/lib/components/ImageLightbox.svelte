<script lang="ts">
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { hasShareSheet, shareOutAndSay } from '$lib/share/shareOut';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { toast } from '$lib/toast';
	import { buildReverseImageSearchUrl, staysOnDevice, getReverseImageSearchProvider } from '$lib/imageUtilities';
	import MediaViewer from './message/MediaViewer.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';

	interface Props {
		imageUrl?: string | null;
		gallery?: string[];
		/** The name a picture was shared under; its address only holds a storage id. */
		nameOf?: (url: string) => string | null | undefined;
		onClose?: () => void;
	}
	let { imageUrl = null, gallery = [], nameOf, onClose = () => {} }: Props = $props();

	const MIN_ZOOM = 0.25;
	const MAX_ZOOM = 5;

	const set = $derived(imageUrl ? (gallery.length > 0 ? gallery : [imageUrl]) : []);
	/** The picture on screen: the one that was opened, until the person moves along the set. Without a signed link, so it can be copied and shared. */
	let index = $derived(imageUrl ? Math.max(0, set.indexOf(imageUrl)) : 0);
	const shown = $derived(set[index] ? plainUploadUrl(set[index]) : null);

	let zoom = $state(1);
	let pan = $state({ x: 0, y: 0 });
	let dragging = $state(false);
	let size = $state<{ width: number; height: number } | null>(null);
	let bytes = $state<number | null>(null);

	const name = $derived(shown ? nameOf?.(shown) || fileName(shown) : '');
	const facts = $derived([
		...(set.length > 1 ? [`${index + 1} / ${set.length}`] : []),
		...(size ? [`${size.width} × ${size.height}`] : []),
		...(bytes === null ? [] : [formatBytes(bytes)])
	]);

	$effect(() => {
		const url = shown;
		zoom = 1;
		pan = { x: 0, y: 0 };
		size = null;
		bytes = null;
		if (!url) return;
		const stop = new AbortController();
		// Already in the browser's cache; pictures from elsewhere may refuse, and then have no size.
		fetchUpload(url, { signal: stop.signal })
			.then(async (response) => { if (response.ok) bytes = (await response.blob()).size; })
			.catch(() => {});
		return () => stop.abort();
	});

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

	function zoomTo(next: number): void {
		zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
		if (zoom <= 1) pan = { x: 0, y: 0 };
	}
	function move(step: 1 | -1): void {
		if (set.length > 1) index = (index + step + set.length) % set.length;
	}
	function drag(event: PointerEvent): void {
		if (event.button !== 0 || zoom <= 1) return;
		event.preventDefault();
		const target = event.currentTarget as HTMLElement;
		const from = { x: event.clientX - pan.x, y: event.clientY - pan.y };
		target.setPointerCapture(event.pointerId);
		dragging = true;
		const follow = (next: PointerEvent) => { pan = { x: next.clientX - from.x, y: next.clientY - from.y }; };
		const stop = () => {
			dragging = false;
			target.removeEventListener('pointermove', follow);
			target.removeEventListener('pointerup', stop);
			target.removeEventListener('pointercancel', stop);
		};
		target.addEventListener('pointermove', follow);
		target.addEventListener('pointerup', stop);
		target.addEventListener('pointercancel', stop);
	}

	/** Esc belongs to the viewer itself (modalFocus). */
	const KEYS: Record<string, () => void> = {
		ArrowLeft: () => move(-1),
		ArrowRight: () => move(1),
		'+': () => zoomTo(zoom + 0.25),
		'=': () => zoomTo(zoom + 0.25),
		'-': () => zoomTo(zoom - 0.25),
		'0': () => zoomTo(1)
	};
	function onkeydown(event: KeyboardEvent): void {
		// An open menu has the keyboard, and browser shortcuts stay the browser's.
		if (!shown || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target as Element | null)?.closest?.('[role="menu"]')) return;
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

{#snippet tool(label: string, icon: 'minus' | 'plus' | 'share', run: () => void)}
	<button type="button" class="w-ibtn" aria-label={label} title={label} onclick={run}><Icon name={icon} /></button>
{/snippet}

{#if shown}
	<MediaViewer {name} {facts} onclose={onClose}>
		{#snippet actions()}
			{@render tool($_('messages.viewer.zoom_out'), 'minus', () => zoomTo(zoom - 0.25))}
			<button type="button" class="w-btn w-btn--quiet zoom" aria-label={$_('messages.viewer.reset_zoom')} title={$_('messages.viewer.reset_zoom')} onclick={() => zoomTo(1)}>{Math.round(zoom * 100)}%</button>
			{@render tool($_('messages.viewer.zoom_in'), 'plus', () => zoomTo(zoom + 0.25))}
			<span class="part" aria-hidden="true"></span>
			{#if !local}{@render tool($_('messages.viewer.forward_share'), 'share', () => void share())}{/if}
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
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions (keys + - 0 and the bar do the same) -->
		<img
			src={shownUrl(shown)}
			alt={name}
			draggable="false"
			class:zoomed={zoom > 1}
			class:dragging
			style:transform="translate({pan.x}px, {pan.y}px) scale({zoom})"
			onload={(event) => { const image = event.currentTarget as HTMLImageElement; size = image.naturalWidth ? { width: image.naturalWidth, height: image.naturalHeight } : null; }}
			onpointerdown={drag}
			ondblclick={() => zoomTo(zoom > 1 ? 1 : 2)}
			onwheel={(event) => { event.preventDefault(); zoomTo(zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15)); }}
		/>
		{#if set.length > 1}
			<button type="button" class="w-ibtn step step--back" aria-label={$_('messages.viewer.previous')} title={$_('messages.viewer.previous')} onclick={() => move(-1)}><Icon name="chevLeft" /></button>
			<button type="button" class="w-ibtn step step--on" aria-label={$_('messages.viewer.next')} title={$_('messages.viewer.next')} onclick={() => move(1)}><Icon name="chevRight" /></button>
		{/if}
	</MediaViewer>
{/if}

<style>
	img {
		display: block;
		max-width: 100%;
		max-height: 100%;
		min-height: 0;
		object-fit: contain;
		transition: transform var(--w-dur-1) var(--w-ease);
		user-select: none;
	}
	img.zoomed {
		cursor: grab;
		touch-action: none;
	}
	img.dragging {
		cursor: grabbing;
		transition: none;
	}
	.zoom {
		min-width: 56px;
		padding-inline: 4px;
		font: var(--w-t-mono);
		font-variant-numeric: tabular-nums;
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
