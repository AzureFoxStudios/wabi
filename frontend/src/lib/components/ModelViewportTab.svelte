<script lang="ts">
	import { embedsBlocked } from '$lib/desktopEmbeds';
	import EmbedNotice from './EmbedNotice.svelte';
	import { _ } from '$lib/i18n';
	import { sketchfabSource, modelLinkError } from '$lib/modelSource';
	import { onMount } from 'svelte';
	import ModelViewerLauncher from './ModelViewerLauncher.svelte';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import {
		clearModelViewport,
		modelViewportHistory,
		modelViewportSelection,
		openModelViewport,
		openModelViewportHistoryEntry,
		openTemporaryModelViewport
	} from '$lib/modelViewportTab';

	let host: HTMLDivElement | null = null;
	let viewerHeight = 420;
	let localFileInput: HTMLInputElement | null = null;
	let viewerUiHidden = false;
	let showUrlRow = false;
	let modelUrl = '';
	let linkError = '';
	$: hostedModel = sketchfabSource($modelViewportSelection?.src || '');

	// Made by scripts/make-sample-model.mjs and part of the app, not of a server.
	const SAMPLE_MODEL_NAME = 'Flanged bearing (sample).glb';
	async function openSample(): Promise<void> {
		try {
			const response = await fetch('/sample-model.glb');
			if (!response.ok) throw new Error(String(response.status));
			openTemporaryModelViewport(new File([await response.arrayBuffer()], SAMPLE_MODEL_NAME, { type: 'model/gltf-binary' }));
		} catch {
			linkError = $_('model_tab.sample_failed');
		}
	}

	function recalcHeight(): void {
		if (!host) return;
		const next = Math.max(280, host.clientHeight);
		viewerHeight = next;
	}

	onMount(() => {
		const observer = new ResizeObserver(() => recalcHeight());
		if (host) observer.observe(host);
		recalcHeight();
		return () => observer.disconnect();
	});

	function openTempPicker(): void {
		localFileInput?.click();
	}

	function handleLocalModelSelect(event: Event): void {
		const target = event.target as HTMLInputElement;
		const selected = target.files?.[0];
		if (!selected) return;
		openTemporaryModelViewport(selected);
		target.value = '';
	}

	function fileNameFromUrl(raw: string): string {
		try {
			const last = new URL(raw).pathname.split('/').filter(Boolean).pop();
			if (last) return decodeURIComponent(last);
		} catch {
			// Not an absolute URL — fall through to the plain-path parse below.
		}
		const last = raw.split('?')[0].split('#')[0].split('/').filter(Boolean).pop();
		return last || $_('model_tab.remote_model');
	}

	function loadFromUrl(raw: string, fallbackName?: string): void {
		const trimmed = raw.trim();
		if (!trimmed) return;
		linkError = modelLinkError(trimmed) || '';
		if (linkError) return;
		openModelViewport(trimmed, fallbackName || fileNameFromUrl(trimmed));
		modelUrl = '';
		showUrlRow = false;
	}

	$: recentItems = $modelViewportHistory.map((model) => ({
		id: model.id,
		label: model.fileName,
		icon: model.source === 'local-temp' ? ('file' as const) : ('link' as const),
		onSelect: () => openModelViewportHistoryEntry(model.id)
	}));
</script>

<div class="models" bind:this={host}>
	{#if $modelViewportSelection}
		{#if !viewerUiHidden}
			<!-- In the flow above the canvas, never over it: the viewer keeps its own controls in every corner. -->
			<div class="bar">
				<span class="name" title={$modelViewportSelection.fileName}>{$modelViewportSelection.fileName}</span>
				{#if recentItems.length > 1}
					<Menu label={$_('model_tab.recent_models')} triggerLabel={$_('model_tab.recent_models')} title={$_('model_tab.recent_models')} align="end" items={recentItems}><Icon name="history" /></Menu>
				{/if}
				<button type="button" class="w-ibtn" aria-label={$_('model_tab.hide_aria')} title={$_('model_tab.hide_title')} on:click={() => (viewerUiHidden = true)}><Icon name="eyeOff" /></button>
				<button type="button" class="w-ibtn" aria-label={$_('model_tab.close_viewer')} title={$_('model_tab.close_viewer_title')} on:click={clearModelViewport}><Icon name="x" /></button>
			</div>
		{/if}
		<div class="canvas">
			{#if hostedModel}
				<p class="hosted">{$_('model_tab.hosted')} · <a href={hostedModel.pageUrl} target="_blank" rel="noopener noreferrer">{$_('model_tab.open_original')}</a></p>
				{#if embedsBlocked()}<EmbedNotice name="Sketchfab" href={hostedModel.pageUrl} />{:else}<iframe src={hostedModel.embedUrl} title={$_('model_tab.sketchfab_viewer')} allow="fullscreen; xr-spatial-tracking" allowfullscreen referrerpolicy="no-referrer"></iframe>{/if}
			{:else}
				<ModelViewerLauncher bind:hideUi={viewerUiHidden} src={$modelViewportSelection.src} fileName={$modelViewportSelection.fileName} height={viewerHeight} fullBleed={true} lazyLoad={false} />
			{/if}
		</div>
	{:else}
		<div class="start">
			<Icon name="box" size={28} />
			<h3>{$_('model_tab.no_model')}</h3>
			<p>{$_('model_tab.empty_hint')}</p>
			<div class="ways">
				<button type="button" class="w-btn w-btn--primary" title={$_('model_tab.open_computer_desc')} on:click={openTempPicker}>{$_('model_tab.open_computer')}</button>
				<button type="button" class="w-btn w-btn--quiet" title={$_('model_tab.link_example_desc')} aria-expanded={showUrlRow} on:click={() => (showUrlRow = !showUrlRow)}>{$_('model_tab.link_example')}<Icon name={showUrlRow ? 'chevUp' : 'chevDown'} size={16} /></button>
			</div>
			{#if showUrlRow}
				<form class="link" on:submit|preventDefault={() => loadFromUrl(modelUrl)}>
					<input class="w-field" type="url" placeholder="https://example.com/model.glb" aria-label={$_('model_tab.file_or_url')} bind:value={modelUrl} />
					<button class="w-btn" type="submit" disabled={!modelUrl.trim()}>{$_('model_tab.open_link')}</button>
					<button class="w-btn w-btn--quiet" type="button" on:click={openSample}>{$_('model_tab.try_sample')}</button>
				</form>
				<p class="help">{$_('model_tab.link_help')}</p>
			{/if}
			{#if linkError}<p role="alert" class="error">{linkError}</p>{/if}
			{#if $modelViewportHistory.length > 0}
				<h4 class="w-kicker">{$_('model_tab.recent_models')}</h4>
				<ul>
					{#each $modelViewportHistory as model (model.id)}
						<li>
							<button type="button" title={model.src} on:click={() => openModelViewportHistoryEntry(model.id)}>
								<Icon name={model.source === 'local-temp' ? 'file' : 'link'} size={16} />
								<span>{model.fileName}</span>
								{#if model.source === 'local-temp'}<span class="w-tag">{$_('model_tab.temp')}</span>{/if}
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}
	<input bind:this={localFileInput} hidden type="file" accept=".glb,.gltf,.obj,.stl" on:change={handleLocalModelSelect} />
</div>

<style>
	.models {
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		min-height: 0;
		overflow: hidden;
		color: var(--w-text);
	}
	.bar {
		display: flex;
		flex: none;
		align-items: center;
		gap: 2px;
		min-height: 44px;
		padding: 0 12px 0 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.canvas {
		position: relative;
		display: flex;
		flex: 1;
		flex-direction: column;
		min-height: 0;
	}
	/* The renderer sizes its backing store from the host box, so the canvas fills it exactly. */
	.canvas :global(.model-viewer.full-bleed) {
		display: flex;
		flex: 1;
		flex-direction: column;
		height: auto;
		min-height: 0;
	}
	.canvas :global(canvas) {
		display: block;
		flex: 1;
		width: 100% !important;
		height: 100% !important;
		min-height: 0;
	}
	.hosted {
		margin: 0;
		padding: 10px 20px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	iframe {
		flex: 1;
		width: 100%;
		min-height: 300px;
		border: 0;
	}

	.start {
		display: flex;
		flex: 1;
		flex-direction: column;
		align-items: flex-start;
		min-height: 0;
		padding: 24px 20px;
		overflow-y: auto;
	}
	.start > :global(svg) {
		flex: none;
		color: var(--w-faint);
	}
	h3 {
		margin: 14px 0 6px;
		font: var(--w-t-subhead);
	}
	.start p {
		max-width: 52ch;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.start .error {
		margin-top: 8px;
		color: var(--w-danger);
	}
	.start .help {
		margin-top: 8px;
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.ways {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-top: 16px;
	}
	.link {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		width: 100%;
		max-width: 560px;
		margin-top: 12px;
	}
	.link input {
		flex: 1 1 200px;
		min-width: 0;
	}
	h4 {
		width: 100%;
		margin: 24px 0 0;
		padding-bottom: 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	ul {
		width: 100%;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	li button {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		min-height: 40px;
		padding: 0;
		border: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: none;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: left;
		cursor: pointer;
	}
	li button:hover {
		background: var(--w-raise);
	}
	li button:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	li button :global(svg) {
		flex: none;
		color: var(--w-faint);
	}
	li button > span:not(.w-tag) {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
