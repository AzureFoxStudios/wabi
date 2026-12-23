<script context="module" lang="ts">
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import type { ZipPreviewMetadata as ZipPreviewCacheValue } from '$lib/zip/zipPreview';
	const CACHE_TTL_MS = 10 * 60 * 1000;
	const CACHE_MAX_ITEMS = 120;
	interface ZipPreviewCacheEntry { metadata: ZipPreviewCacheValue; cachedAt: number; }
	const previewCache = new Map<string, ZipPreviewCacheEntry>();
	function readPreviewCache(key: string): ZipPreviewCacheValue | null {
		const cacheEntry = previewCache.get(key);
		if (!cacheEntry) return null;
		if (Date.now() - cacheEntry.cachedAt > CACHE_TTL_MS) { previewCache.delete(key); return null; }
		previewCache.delete(key);
		previewCache.set(key, cacheEntry);
		return cacheEntry.metadata;
	}
	function writePreviewCache(key: string, metadata: ZipPreviewCacheValue): void {
		if (previewCache.has(key)) previewCache.delete(key);
		previewCache.set(key, { metadata, cachedAt: Date.now() });
		while (previewCache.size > CACHE_MAX_ITEMS) { const oldestKey = previewCache.keys().next().value as string | undefined; if (!oldestKey) return; previewCache.delete(oldestKey); }
	}
</script>

<script lang="ts">
	import { onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { readZipEntryBytes, readZipPreviewMetadata, type ZipByteSource, type ZipPreviewEntry, type ZipPreviewMetadata } from '$lib/zip/zipPreview';
	import { openHttpZipSource, ZipTooLargeError } from '$lib/zip/zipHttpSource';
	import { setZipPreviewSortMode, zipPreviewSettingsStore, type ZipPreviewSortMode } from '$lib/zip/zipPreviewSettings';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import './ZipPreviewPanel.css';

	// Only applies when a server cannot send part of a file; otherwise any size previews.
	const MAX_WHOLE_ARCHIVE_BYTES = 25 * 1024 * 1024;
	const MAX_RENDER_ENTRIES = 200;
	const FETCH_TIMEOUT_MS = 20000;
	const INLINE_TEXT_PREVIEW_MAX_BYTES = 64 * 1024;
	const INLINE_TEXT_PREVIEW_MAX_CHARS = 4000;
	const INLINE_IMAGE_PREVIEW_MAX_BYTES = 1024 * 1024;
	const TEXT_EXTENSIONS = new Set(['txt', 'md', 'json', 'csv', 'tsv', 'xml', 'html', 'log', 'yml', 'yaml', 'ini']);
	const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

	export let fileUrl = '';
	export let fileName = '';
	export let fileSize: number | undefined;
	export let encrypted = false;

	let isExpanded = false;
	let isLoading = false;
	let errorMessage = '';
	let metadata: ZipPreviewMetadata | null = null;
	let archive: ZipByteSource | null = null;
	let filterQuery = '';
	let normalizedFilter = '';
	let filteredEntries: ZipPreviewEntry[] = [];
	let sortedEntries: ZipPreviewEntry[] = [];
	let activeController: AbortController | null = null;
		let previousIdentity = '';
	let inlinePreviewPath: string | null = null;
	let inlinePreviewKind: 'text' | 'image' | null = null;
	let inlinePreviewText = '';
	let inlinePreviewImageUrl = '';
	let inlinePreviewError = '';
	let inlinePreviewLoadingPath: string | null = null;

	function t(key: string, values?: Record<string, unknown>): string { if (values) return get(_)(key, { values } as any); return get(_)(key); }
	function formatBytes(bytes: number): string { if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / (1024 * 1024)).toFixed(1)} MB`; }
	function describeCompression(method: number): string { if (method === 0) return t('messages.zip_preview.method_store'); if (method === 8) return t('messages.zip_preview.method_deflate'); return t('messages.zip_preview.method_other', { method }); }
	function getPathExtension(path: string): string { const slashIndex = path.lastIndexOf('/'); const name = slashIndex >= 0 ? path.slice(slashIndex + 1) : path; const dotIndex = name.lastIndexOf('.'); if (dotIndex < 0) return ''; return name.slice(dotIndex + 1).toLowerCase(); }
	function getEntrySortName(path: string): string { const slashIndex = path.lastIndexOf('/'); return (slashIndex >= 0 ? path.slice(slashIndex + 1) : path).toLowerCase(); }
	function sortEntries(entries: ZipPreviewEntry[], mode: ZipPreviewSortMode): ZipPreviewEntry[] {
		const sorted = entries.slice();
		sorted.sort((a, b) => {
			if (mode === 'name_desc') { const byName = getEntrySortName(b.path).localeCompare(getEntrySortName(a.path)); if (byName !== 0) return byName; return b.path.localeCompare(a.path); }
			if (mode === 'size_desc') { const bySize = b.uncompressedSize - a.uncompressedSize; if (bySize !== 0) return bySize; return a.path.localeCompare(b.path); }
			if (mode === 'size_asc') { const bySize = a.uncompressedSize - b.uncompressedSize; if (bySize !== 0) return bySize; return a.path.localeCompare(b.path); }
			const byName = getEntrySortName(a.path).localeCompare(getEntrySortName(b.path)); if (byName !== 0) return byName; return a.path.localeCompare(b.path);
		});
		return sorted;
	}
	const KINDS: [IconName, string[]][] = [['box', ['zip', 'rar', '7z', 'tar', 'gz']], ['book', ['pdf', 'doc', 'docx']], ['video', ['mp4', 'mov', 'webm', 'mkv']], ['signal', ['mp3', 'wav', 'flac', 'ogg']]];
	function getEntryIcon(entry: ZipPreviewEntry): IconName {
		if (entry.isDirectory) return 'folder';
		const ext = getPathExtension(entry.path);
		if (IMAGE_EXTENSIONS.has(ext)) return 'image';
		if (TEXT_EXTENSIONS.has(ext)) return 'note';
		return KINDS.find(([, list]) => list.includes(ext))?.[0] ?? 'file';
	}
	$: sortOptions = (['name_asc', 'name_desc', 'size_desc', 'size_asc'] as const).map((value) => ({ value, label: $_(`messages.zip_preview.sort.${value}`) }));
	function cacheKey(): string { return `${fileUrl}::${fileName || 'unnamed'}::${fileSize ?? 'unknown'}`; }
	function stopActiveRequest(): void { if (activeController) { activeController.abort(); activeController = null; } }
	function revokeInlinePreviewImage(): void { if (!inlinePreviewImageUrl) return; try { URL.revokeObjectURL(inlinePreviewImageUrl); } catch {} inlinePreviewImageUrl = ''; }
	function resetInlinePreviewState(): void { revokeInlinePreviewImage(); inlinePreviewPath = null; inlinePreviewKind = null; inlinePreviewText = ''; inlinePreviewError = ''; inlinePreviewLoadingPath = null; }
	function normalizeError(error: unknown): string { if (error instanceof ZipTooLargeError) return t('messages.zip_preview.errors.too_large', { limit: formatBytes(error.limit) }); const raw = error instanceof Error ? error.message : String(error ?? ''); if (raw.toLowerCase().includes('abort')) return t('messages.zip_preview.errors.timeout'); return raw || t('messages.zip_preview.errors.failed'); }
	async function ensureArchive(): Promise<ZipByteSource> {
		if (archive) return archive;
		if (!fileUrl) throw new Error(t('messages.zip_preview.errors.failed'));
		stopActiveRequest();
		const controller = new AbortController();
		activeController = controller;
		const opened = await openHttpZipSource(fileUrl, { fetchImpl: ((url: string, init?: RequestInit) => fetchUpload(url, init)) as typeof fetch, knownSize: fileSize, maxWholeBytes: MAX_WHOLE_ARCHIVE_BYTES, timeoutMs: FETCH_TIMEOUT_MS, signal: controller.signal });
		if (activeController === controller) archive = opened;
		return opened;
	}
	function isInlineTextPreviewable(entry: ZipPreviewEntry): boolean { if (entry.isDirectory || entry.encrypted) return false; if (entry.uncompressedSize > INLINE_TEXT_PREVIEW_MAX_BYTES) return false; return TEXT_EXTENSIONS.has(getPathExtension(entry.path)); }
	function isInlineImagePreviewable(entry: ZipPreviewEntry): boolean { if (entry.isDirectory || entry.encrypted) return false; if (entry.uncompressedSize > INLINE_IMAGE_PREVIEW_MAX_BYTES) return false; if (entry.compressedSize > INLINE_IMAGE_PREVIEW_MAX_BYTES) return false; return IMAGE_EXTENSIONS.has(getPathExtension(entry.path)); }
	function isInlinePreviewable(entry: ZipPreviewEntry): boolean { if (!$zipPreviewSettingsStore.inlinePreviewEnabled) return false; return isInlineTextPreviewable(entry) || isInlineImagePreviewable(entry); }
	function imageMimeFromPath(path: string): string { const ext = getPathExtension(path); if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'; if (ext === 'gif') return 'image/gif'; if (ext === 'webp') return 'image/webp'; return 'image/png'; }
	async function toggleInlinePreview(entry: ZipPreviewEntry): Promise<void> {
		if (inlinePreviewPath === entry.path && !inlinePreviewLoadingPath) { resetInlinePreviewState(); return; }
		resetInlinePreviewState();
		inlinePreviewPath = entry.path;
		inlinePreviewLoadingPath = entry.path;
		try {
			const source = await ensureArchive();
			if (isInlineTextPreviewable(entry)) { const payload = await readZipEntryBytes(source, entry, { maxOutputBytes: INLINE_TEXT_PREVIEW_MAX_BYTES }); inlinePreviewText = new TextDecoder('utf-8').decode(payload).slice(0, INLINE_TEXT_PREVIEW_MAX_CHARS); inlinePreviewKind = 'text'; return; }
			if (isInlineImagePreviewable(entry)) { const payload = await readZipEntryBytes(source, entry, { maxOutputBytes: INLINE_IMAGE_PREVIEW_MAX_BYTES }); const normalizedPayload = new Uint8Array(payload.byteLength); normalizedPayload.set(payload); inlinePreviewImageUrl = URL.createObjectURL(new Blob([normalizedPayload.buffer], { type: imageMimeFromPath(entry.path) })); inlinePreviewKind = 'image'; return; }
			throw new Error('Inline preview is not available for this entry.');
		} catch (error) { inlinePreviewError = normalizeError(error); inlinePreviewKind = null; } finally { inlinePreviewLoadingPath = null; }
	}

	$: normalizedFilter = filterQuery.trim().toLowerCase();
	$: filteredEntries = metadata ? normalizedFilter.length === 0 ? metadata.entries : metadata.entries.filter((entry) => entry.path.toLowerCase().includes(normalizedFilter)) : [];
	$: sortedEntries = sortEntries(filteredEntries, $zipPreviewSettingsStore.sortMode);
	$: { const identity = `${fileUrl}::${fileName || 'unnamed'}::${fileSize ?? 'unknown'}::${encrypted ? '1' : '0'}`; if (identity !== previousIdentity) { previousIdentity = identity; stopActiveRequest(); isExpanded = false; isLoading = false; errorMessage = ''; metadata = null; archive = null; filterQuery = ''; resetInlinePreviewState(); } }
	onDestroy(() => { stopActiveRequest(); resetInlinePreviewState(); });

	async function loadPreview(): Promise<void> {
		if (metadata || isLoading) return;
		if (!fileUrl) { errorMessage = t('messages.zip_preview.errors.failed'); return; }
		if (encrypted) { errorMessage = t('messages.zip_preview.errors.encrypted'); return; }
		const key = cacheKey();
		const cached = readPreviewCache(key);
		if (cached) { metadata = cached; return; }
		isLoading = true;
		errorMessage = '';
		try { const source = await ensureArchive(); const parsed = await readZipPreviewMetadata(source, { maxEntries: MAX_RENDER_ENTRIES }); metadata = parsed; writePreviewCache(key, parsed); } catch (error) { errorMessage = normalizeError(error); } finally { isLoading = false; }
	}
	async function retryPreview(): Promise<void> { if (isLoading) return; errorMessage = ''; metadata = null; archive = null; resetInlinePreviewState(); await loadPreview(); }
	async function togglePreview(): Promise<void> { isExpanded = !isExpanded; if (isExpanded) { await loadPreview(); return; } stopActiveRequest(); archive = null; isLoading = false; filterQuery = ''; resetInlinePreviewState(); }
</script>

{#if $zipPreviewSettingsStore.enabled}
	<div class="zip-preview">
		<button class="w-btn w-btn--sm w-btn--quiet" type="button" on:click={togglePreview} aria-expanded={isExpanded}>
			<Icon name={isExpanded ? 'chevDown' : 'chevRight'} />{isExpanded ? $_('messages.zip_preview.hide') : $_('messages.zip_preview.show')}
		</button>
		{#if isExpanded}
			<div class="zip-panel">
				{#if isLoading}
					<LoadLine active label={$_('messages.zip_preview.loading')} />
				{:else if errorMessage}
					<Notice title={errorMessage} onretry={retryPreview} retryLabel={$_('messages.zip_preview.retry')} />
				{:else if metadata}
					<p class="zip-meta">{$_('messages.zip_preview.entries', { values: { count: metadata.entryCount } })} · {$_('messages.zip_preview.uncompressed', { values: { size: formatBytes(metadata.totalUncompressedSize) } })} · {$_('messages.zip_preview.compressed', { values: { size: formatBytes(metadata.totalCompressedSize) } })}</p>
					{#if metadata.encryptedEntryCount > 0}<p class="zip-note"><Icon name="lock" />{$_('messages.zip_preview.encrypted_entries', { values: { count: metadata.encryptedEntryCount } })}</p>{/if}
					{#if metadata.entries.length === 0}
						<p class="zip-note">{$_('messages.zip_preview.empty')}</p>
					{:else}
						<div class="zip-controls">
							<input class="w-field" type="search" bind:value={filterQuery} placeholder={$_('messages.zip_preview.filter_placeholder')} aria-label={$_('messages.zip_preview.filter_placeholder')} />
							<Select options={sortOptions} value={$zipPreviewSettingsStore.sortMode} ariaLabel={$_('model_inspect.sort')} onchange={(value) => setZipPreviewSortMode(value as ZipPreviewSortMode)} />
						</div>
						{#if normalizedFilter.length > 0 && sortedEntries.length > 0}<p class="zip-note">{$_('messages.zip_preview.filter_results', { values: { shown: sortedEntries.length, total: metadata.entries.length } })}</p>{/if}
						{#if sortedEntries.length === 0}
							<p class="zip-note">{$_('messages.zip_preview.no_matches')}</p>
						{:else}
							<ul>
								{#each sortedEntries as entry (`${entry.path}-${entry.localHeaderOffset}`)}
									<li>
										<div class="zip-row">
											<Icon name={getEntryIcon(entry)} />
											<span class="zip-path" title={entry.path}>{entry.path}</span>
											{#if isInlinePreviewable(entry)}<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => void toggleInlinePreview(entry)}>{inlinePreviewPath === entry.path ? $_('messages.zip_preview.preview.hide') : $_('messages.zip_preview.preview.show')}</button>{/if}
											{#if !entry.isDirectory}<span class="zip-size" title={describeCompression(entry.compressionMethod)}>{formatBytes(entry.uncompressedSize)}</span>{/if}
										</div>
										{#if inlinePreviewPath === entry.path}
											<div class="zip-inline">
												{#if inlinePreviewLoadingPath === entry.path}<LoadLine active label={$_('messages.zip_preview.preview.loading')} />
												{:else if inlinePreviewError}<Notice title={inlinePreviewError} />
												{:else if inlinePreviewKind === 'text'}<pre>{inlinePreviewText}</pre>
												{:else if inlinePreviewKind === 'image' && inlinePreviewImageUrl}<img src={inlinePreviewImageUrl} alt={entry.path} decoding="async" />
												{:else}<p class="zip-note">{$_('messages.zip_preview.preview.unavailable')}</p>{/if}
											</div>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					{/if}
					{#if metadata.truncated}<p class="zip-note">{$_('messages.zip_preview.truncated', { values: { count: metadata.entries.length } })}</p>{/if}
				{/if}
			</div>
		{/if}
	</div>
{/if}
