<script lang="ts">
	import { localFileUrl, revokeLocalFileUrl } from '$lib/fileLinks/localFiles';
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { _ } from '$lib/i18n';
	import PreviewState from '$lib/components/cad/PreviewState.svelte';
	import { onDestroy, untrack } from 'svelte';
	import { getApiBase, fetchWithTimeout, parseApiJson } from '$lib/api/utils';
	import { getAuthToken } from '$lib/authSession';
	import CadDocument2DViewer from './CadDocument2DViewer.svelte';

	let {
		src,
		fileName = 'Drawing.dwg',
		height = 460,
		fullBleed = false,
		lazyLoad = true,
		channelId = null
	}: {
		src: string;
		fileName?: string;
		height?: number;
		fullBleed?: boolean;
		lazyLoad?: boolean;
		channelId?: string | null;
	} = $props();

	const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
	const CONVERSION_TIMEOUT_MS = 55_000;
	let started = $state(false);
	let converting = $state(false);
	let previewSrc = $state('');
	let error = $state('');
	let retryNonce = $state(0);
	let generation = 0;
	let activeAbort: AbortController | null = null;

	$effect(() => {
		if (!lazyLoad) started = true;
	});

	function revokePreview(): void {
		if (!previewSrc) return;
		revokeLocalFileUrl(previewSrc);
		previewSrc = '';
	}

	function stopInFlight(): void {
		activeAbort?.abort();
		activeAbort = null;
	}

	async function jsonError(response: Response, fallback: string): Promise<string> {
		try {
			const payload = await parseApiJson(response.clone()) as { error?: unknown } | null;
			if (typeof payload?.error === 'string' && payload.error.trim()) return payload.error.trim();
		} catch { /* fall through */ }
		try {
			const text = (await response.text()).trim();
			if (text && !/^<!doctype|^<html/i.test(text)) return text.slice(0, 800);
		} catch { /* fall through */ }
		return fallback;
	}

	async function sourceBytes(source: string, signal: AbortSignal): Promise<ArrayBuffer> {
		const response = await fetchUpload(source, { signal });
		if (!response.ok) throw new Error($_('cad.err_load', { values: { status: response.status } }));
		const declared = Number(response.headers.get('content-length') || 0);
		if (declared > MAX_SOURCE_BYTES) throw new Error($_('cad.err_src_limit'));
		const buffer = await response.arrayBuffer();
		if (buffer.byteLength > MAX_SOURCE_BYTES) throw new Error($_('cad.err_src_limit'));
		if (buffer.byteLength === 0) throw new Error($_('cad.err_empty_file'));
		return buffer;
	}

	async function convert(source: string, requestGeneration: number, controller: AbortController): Promise<void> {
		try {
			const server = getApiBase().replace(/\/+$/, '');
			const token = getAuthToken(server);
			if (!token) throw new Error($_('cad.err_sign_in'));
			const headers = { Authorization: `Bearer ${token}` };

			const capabilities = await fetchWithTimeout(`${server}/api/cad/capabilities`, {
				headers,
				signal: controller.signal,
				timeoutMs: 8_000
			});
			if (!capabilities.ok) {
				throw new Error(await jsonError(capabilities, $_('cad.err_check_status', { values: { status: capabilities.status } })));
			}
			const capabilityPayload = await parseApiJson(capabilities) as { dwg_to_dxf?: boolean } | null;
			if (!capabilityPayload) {
				throw new Error($_('cad.err_no_api'));
			}
			if (!capabilityPayload.dwg_to_dxf) {
				throw new Error($_('cad.err_no_helper'));
			}
			if (requestGeneration !== generation || controller.signal.aborted) return;

			const bytes = await sourceBytes(source, controller.signal);
			if (requestGeneration !== generation || controller.signal.aborted) return;
			const response = await fetchWithTimeout(`${server}/api/cad/dwg-to-dxf`, {
				method: 'POST',
				headers: {
					...headers,
					'Content-Type': 'application/vnd.dwg'
				},
				body: bytes,
				signal: controller.signal,
				timeoutMs: CONVERSION_TIMEOUT_MS
			});
			if (!response.ok) {
				throw new Error(await jsonError(response, $_('cad.err_convert_status', { values: { status: response.status } })));
			}
			const declared = Number(response.headers.get('content-length') || 0);
			if (declared > MAX_SOURCE_BYTES) throw new Error($_('cad.err_dxf_limit'));
			const dxf = await response.arrayBuffer();
			if (dxf.byteLength === 0) throw new Error($_('cad.err_empty_dxf'));
			if (dxf.byteLength > MAX_SOURCE_BYTES) throw new Error($_('cad.err_dxf_limit'));
			if (requestGeneration !== generation || controller.signal.aborted) return;

			revokePreview();
			previewSrc = localFileUrl(new Blob([dxf], { type: 'text/plain;charset=utf-8' }));
		} catch (reason) {
			if (requestGeneration === generation && !controller.signal.aborted) {
				error = reason instanceof Error ? reason.message : $_('cad.err_generic');
			}
		} finally {
			if (requestGeneration === generation) converting = false;
		}
	}

	function begin(source: string): void {
		stopInFlight();
		const requestGeneration = ++generation;
		const controller = new AbortController();
		activeAbort = controller;
		revokePreview();
		error = '';
		converting = true;
		void convert(source, requestGeneration, controller);
	}

	function start(): void { started = true; }
	function retry(): void { retryNonce += 1; }

	$effect(() => {
		const source = src;
		const shouldStart = started;
		const retry = retryNonce;
		void retry;
		if (!shouldStart) return;
		untrack(() => begin(source));
	});

	onDestroy(() => {
		generation += 1;
		stopInFlight();
		revokePreview();
	});
</script>

<div class="adapter" class:full-bleed={fullBleed} style={`--viewer-height:${Math.max(220, height)}px`}>
	{#if !started}
		<PreviewState mode="start" title={$_('cad.activate')} detail={`${fileName} · ${$_('cad.activate_hint')}`} onstart={start} />
	{:else if previewSrc}
		<CadDocument2DViewer src={previewSrc} {fileName} {height} compact={!fullBleed} {channelId} sourceIdentity={src} />
		{#if fullBleed}<span class="source" title={fileName}>{$_('cad.source_badge')}</span>{/if}
	{:else if error}
		<PreviewState mode="error" title={$_('cad.unavailable')} detail={error} onretry={retry} retryLabel={$_('cad.retry')} />
	{:else}
		<PreviewState mode="busy" title={$_('cad.preparing')} detail={converting ? $_('cad.checking') : $_('cad.starting')} />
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
