<script lang="ts">
	import { load3mfLoader, loadGltfExporter, readModel } from '$lib/threeEngine';
	import { localFileUrl, revokeLocalFileUrl } from '$lib/fileLinks/localFiles';
	import { _ } from '$lib/i18n';
	import PreviewState from '$lib/components/cad/PreviewState.svelte';
	import { onDestroy, untrack } from 'svelte';
	import ModelViewer3D from './ModelViewer3D.svelte';

	let {
		src,
		fileName = 'Model.3mf',
		height = 320,
		fullBleed = false,
		lazyLoad = true,
		hideUi = $bindable(false)
	}: {
		src: string;
		fileName?: string;
		height?: number;
		fullBleed?: boolean;
		lazyLoad?: boolean;
		hideUi?: boolean;
	} = $props();

	let started = $state(!lazyLoad);
	let converting = $state(false);
	let previewSrc = $state('');
	let error = $state('');
	let retryNonce = $state(0);
	let generation = 0;
	const previewFileName = $derived(`${fileName.replace(/\.3mf$/i, '') || '3MF model'}.glb`);

	function releaseObject(object: any): void {
		object?.traverse?.((child: any) => {
			child.geometry?.dispose?.();
			const materials = Array.isArray(child.material) ? child.material : [child.material];
			for (const material of materials) {
				if (!material) continue;
				for (const value of Object.values(material)) {
					if (value && typeof value === 'object' && (value as any).isTexture) (value as any).dispose?.();
				}
				material.dispose?.();
			}
		});
	}

	function revokePreview(): void {
		if (!previewSrc) return;
		revokeLocalFileUrl(previewSrc);
		previewSrc = '';
	}

	async function convert3mf(source: string, sourceName: string, requestGeneration: number, signal: AbortSignal): Promise<void> {
		let root: any = null;
		try {
			const [ThreeMFLoader, GLTFExporter, bytes] = await Promise.all([load3mfLoader(), loadGltfExporter(), readModel(source, signal)]);
			if (requestGeneration !== generation) return;

			root = new ThreeMFLoader().parse(bytes);
			root.name ||= sourceName;
			root.updateMatrixWorld?.(true);

			const exporter = new GLTFExporter();
			const result = await exporter.parseAsync(root, {
				binary: true,
				onlyVisible: true,
				trs: false
			});
			if (requestGeneration !== generation) return;
			if (!(result instanceof ArrayBuffer)) throw new Error($_('three_mf.no_glb'));

			previewSrc = localFileUrl(new Blob([result], { type: 'model/gltf-binary' }));
		} catch (reason) {
			if (requestGeneration === generation) {
				error = reason instanceof Error ? reason.message : $_('three_mf.could_not_import');
			}
		} finally {
			releaseObject(root);
			if (requestGeneration === generation) converting = false;
		}
	}

	function start(): void {
		started = true;
	}

	function retry(): void {
		retryNonce += 1;
	}

	$effect(() => {
		const source = src;
		const sourceName = fileName;
		const shouldStart = started;
		const retry = retryNonce;
		void retry;
		if (!shouldStart) return;

		const requestGeneration = ++generation;
		const reading = new AbortController();
		// Not tracked: this reads the finished preview, and would start again each time one is finished.
		untrack(() => {
			revokePreview();
			error = '';
			converting = true;
			void convert3mf(source, sourceName, requestGeneration, reading.signal);
		});
		return () => {
			reading.abort();
			if (generation === requestGeneration) generation += 1;
		};
	});

	onDestroy(() => {
		generation += 1;
		revokePreview();
	});
</script>

<div class="adapter" class:full-bleed={fullBleed} style={`--viewer-height:${Math.max(220, height)}px`}>
	{#if !started}
		<PreviewState mode="start" title={$_('three_mf.activate')} detail={`${fileName} · ${$_('three_mf.imported')}`} onstart={start} />
	{:else if previewSrc}
		<ModelViewer3D src={previewSrc} fileName={previewFileName} {height} {fullBleed} lazyLoad={false} bind:hideUi onRetry={retry} />
		{#if !hideUi}<span class="source" title={fileName}>{$_('three_mf.source', { values: { name: fileName } })}</span>{/if}
	{:else if error}
		<PreviewState mode="error" title={$_('three_mf.unavailable')} detail={error} onretry={retry} />
	{:else}
		<PreviewState mode="busy" title={$_('three_mf.preparing')} detail={converting ? $_('three_mf.reading') : $_('three_mf.starting')} />
	{/if}
</div>

<style>
	.adapter {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		height: var(--viewer-height);
		min-height: 220px;
		overflow: hidden;
	}
	.adapter.full-bleed {
		flex: 1;
		height: auto;
		min-height: 0;
	}
	.adapter > :global(*) {
		flex: 1;
		min-height: 0;
	}
	.adapter > .source {
		position: absolute;
		z-index: 5;
		right: 12px;
		bottom: 12px;
		overflow: hidden;
		max-width: min(360px, calc(100% - 24px));
		padding: 4px 8px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
		background: var(--w-bg2);
		color: var(--w-mute);
		font: var(--w-t-mono);
		text-overflow: ellipsis;
		white-space: nowrap;
		pointer-events: none;
	}
</style>
