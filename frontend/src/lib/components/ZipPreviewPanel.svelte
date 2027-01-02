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
	import { pathMatcher } from '$lib/fileSearch';
	import { createInlinePreview, type InlineContent } from '$lib/zip/inlinePreview';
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
	let errorCause: unknown = null;
	let metadata: ZipPreviewMetadata | null = null;
	let archive: Promise<ZipByteSource> | null = null;
	let listRun = 0;
	let filterQuery = '';
	let filteredEntries: ZipPreviewEntry[] = [];
	let sortedEntries: ZipPreviewEntry[] = [];
	let activeController: AbortController | null = null;
	let previousIdentity = '';
	const inline = createInlinePreview({ read: readInline, createUrl: (image) => URL.createObjectURL(image), revokeUrl: (url) => URL.revokeObjectURL(url) });
	const inlineShown = inline.shown;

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
	/** Stops what is still being fetched. A list that arrives after this is for nobody. */
	function closeArchive(): void { activeController?.abort(); activeController = null; archive = null; listRun += 1; isLoading = false; }
	/** People read one of our own sentences; the cause itself goes to the console through Notice. */
	function sayError(error: unknown, unreadable = 'messages.zip_preview.errors.failed'): string {
		if (error instanceof ZipTooLargeError) return t('messages.zip_preview.errors.too_large', { limit: formatBytes(error.limit) });
		const cause = error instanceof Error ? `${error.name} ${error.message}` : String(error);
		if (/abort/i.test(cause)) return t('messages.zip_preview.errors.timeout');
		// The line failed: worth another try. Anything else lies in the archive itself.
		return t(error instanceof TypeError || /fetch/i.test(cause) ? 'messages.zip_preview.errors.failed' : unreadable);
	}
	/** The list and every file in it share one opening; one that failed is not kept, so the next press tries again. */
	function openArchive(): Promise<ZipByteSource> {
		if (archive) return archive;
		const controller = new AbortController();
		activeController = controller;
		const opened = openHttpZipSource(fileUrl, { fetchImpl: ((url: string, init?: RequestInit) => fetchUpload(url, init)) as typeof fetch, knownSize: fileSize, maxWholeBytes: MAX_WHOLE_ARCHIVE_BYTES, timeoutMs: FETCH_TIMEOUT_MS, signal: controller.signal });
		archive = opened;
		opened.catch(() => { if (archive === opened) archive = null; });
		return opened;
	}
	function isInlineTextPreviewable(entry: ZipPreviewEntry): boolean { if (entry.isDirectory || entry.encrypted) return false; if (entry.uncompressedSize > INLINE_TEXT_PREVIEW_MAX_BYTES) return false; return TEXT_EXTENSIONS.has(getPathExtension(entry.path)); }
	function isInlineImagePreviewable(entry: ZipPreviewEntry): boolean { if (entry.isDirectory || entry.encrypted) return false; if (entry.uncompressedSize > INLINE_IMAGE_PREVIEW_MAX_BYTES) return false; if (entry.compressedSize > INLINE_IMAGE_PREVIEW_MAX_BYTES) return false; return IMAGE_EXTENSIONS.has(getPathExtension(entry.path)); }
	function isInlinePreviewable(entry: ZipPreviewEntry): boolean { return isInlineTextPreviewable(entry) || isInlineImagePreviewable(entry); }
	function imageMimeFromPath(path: string): string { const ext = getPathExtension(path); if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'; if (ext === 'gif') return 'image/gif'; if (ext === 'webp') return 'image/webp'; return 'image/png'; }
	async function readInline(entry: ZipPreviewEntry): Promise<InlineContent> {
		const source = await openArchive();
		if (isInlineTextPreviewable(entry)) {
			const payload = await readZipEntryBytes(source, entry, { maxOutputBytes: INLINE_TEXT_PREVIEW_MAX_BYTES });
			return { text: new TextDecoder('utf-8').decode(payload).slice(0, INLINE_TEXT_PREVIEW_MAX_CHARS) };
		}
		const payload = await readZipEntryBytes(source, entry, { maxOutputBytes: INLINE_IMAGE_PREVIEW_MAX_BYTES });
		const normalizedPayload = new Uint8Array(payload.byteLength);
		normalizedPayload.set(payload);
		return { image: new Blob([normalizedPayload.buffer], { type: imageMimeFromPath(entry.path) }) };
	}

	$: matchesFilter = pathMatcher(filterQuery);
	$: filteredEntries = metadata ? matchesFilter ? metadata.entries.filter((entry) => matchesFilter(entry.path)) : metadata.entries : [];
	$: sortedEntries = sortEntries(filteredEntries, $zipPreviewSettingsStore.sortMode);
	$: { const identity = `${fileUrl}::${fileName || 'unnamed'}::${fileSize ?? 'unknown'}::${encrypted ? '1' : '0'}`; if (identity !== previousIdentity) { previousIdentity = identity; closeArchive(); isExpanded = false; errorMessage = ''; metadata = null; filterQuery = ''; inline.reset(); } }
	onDestroy(() => { closeArchive(); inline.reset(); });

	async function loadPreview(): Promise<void> {
		if (metadata || isLoading) return;
		errorMessage = '';
		errorCause = null;
		if (!fileUrl) { errorMessage = t('messages.zip_preview.errors.failed'); return; }
		if (encrypted) { errorMessage = t('messages.zip_preview.errors.encrypted'); return; }
		const key = cacheKey();
		const cached = readPreviewCache(key);
		if (cached) { metadata = cached; return; }
		isLoading = true;
		const run = ++listRun;
		try {
			const parsed = await readZipPreviewMetadata(await openArchive(), { maxEntries: MAX_RENDER_ENTRIES });
			writePreviewCache(key, parsed);
			if (run === listRun) metadata = parsed;
		} catch (error) {
			if (run === listRun) { errorMessage = sayError(error); errorCause = error; }
		} finally {
			if (run === listRun) isLoading = false;
		}
	}
	async function retryPreview(): Promise<void> { if (isLoading) return; closeArchive(); metadata = null; inline.reset(); await loadPreview(); }
	async function togglePreview(): Promise<void> { isExpanded = !isExpanded; if (isExpanded) { await loadPreview(); return; } closeArchive(); filterQuery = ''; inline.reset(); }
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
					<Notice title={errorMessage} error={errorCause} onretry={retryPreview} retryLabel={$_('messages.zip_preview.retry')} />
				{:else if metadata}
					<p class="zip-meta">{$_('messages.zip_preview.entries', { values: { count: metadata.entryCount } })} · {$_('messages.zip_preview.uncompressed', { values: { size: formatBytes(metadata.totalUncompressedSize) } })} · {$_('messages.zip_preview.compressed', { values: { size: formatBytes(metadata.totalCompressedSize) } })}</p>
					{#if metadata.encryptedEntryCount > 0}<p class="zip-note"><Icon name="lock" />{$_('messages.zip_preview.encrypted_entries', { values: { count: metadata.encryptedEntryCount } })}</p>{/if}
					{#if metadata.entries.length === 0}
						<p class="zip-note">{$_('messages.zip_preview.empty')}</p>
					{:else}
						<div class="zip-controls">
							<input class="w-field" type="search" bind:value={filterQuery} placeholder={$_('messages.zip_preview.filter_placeholder')} aria-label={$_('messages.zip_preview.filter_placeholder')} />
							<Select options={sortOptions} value={$zipPreviewSettingsStore.sortMode} ariaLabel={$_('panels.sort')} onchange={(value) => setZipPreviewSortMode(value as ZipPreviewSortMode)} />
						</div>
						{#if matchesFilter && sortedEntries.length > 0}<p class="zip-note">{$_('messages.zip_preview.filter_results', { values: { shown: sortedEntries.length, total: metadata.entries.length } })}</p>{/if}
						{#if sortedEntries.length === 0}
							<p class="zip-note">{$_('messages.zip_preview.no_matches')}</p>
						{:else}
							<ul>
								{#each sortedEntries as entry (`${entry.path}-${entry.localHeaderOffset}`)}
									<li>
										<div class="zip-row">
											<Icon name={getEntryIcon(entry)} />
											<span class="zip-path" title={entry.path}>{entry.path}</span>
											{#if $zipPreviewSettingsStore.inlinePreviewEnabled && isInlinePreviewable(entry)}<button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={() => void inline.toggle(entry)}>{$inlineShown.entry === entry ? $_('messages.zip_preview.preview.hide') : $_('messages.zip_preview.preview.show')}</button>{/if}
											{#if !entry.isDirectory}<span class="zip-size" title={describeCompression(entry.compressionMethod)}>{formatBytes(entry.uncompressedSize)}</span>{/if}
										</div>
										{#if $inlineShown.entry === entry}
											<div class="zip-inline">
												{#if $inlineShown.loading}<LoadLine active label={$_('messages.zip_preview.preview.loading')} />
												{:else if $inlineShown.error}<Notice title={sayError($inlineShown.error, 'messages.zip_preview.preview.unavailable')} error={$inlineShown.error} />
												{:else if $inlineShown.text !== null}<pre>{$inlineShown.text}</pre>
												{:else if $inlineShown.imageUrl}<img src={$inlineShown.imageUrl} alt={entry.path} decoding="async" />{/if}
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
