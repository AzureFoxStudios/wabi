<script lang="ts">
	import ValueSuggestions from '$lib/suggestions/ValueSuggestions.svelte';
	let pathField = $state<HTMLInputElement>();
	import { _ } from '$lib/i18n';
	import { onDestroy, untrack } from 'svelte';
	import { getLoreFileHistory, getLoreFileDiff, getSignedLoreUrl, type LoreRevision, type LoreFileInfo } from '$lib/api/lore';
	import { newestFirst, revisionSummary, formatRevisionTime, previewKind, SelectionEpoch } from '$lib/lore/workspacePresentation';
	import { revisionAuthor } from '$lib/lore/revisionAuthor';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import LoreDiffViewer from './LoreDiffViewer.svelte';
	import LoreImageCompare from './LoreImageCompare.svelte';

	let { revisions, files, channelId, getToken, isActive, initialPath = '', onBack }: {
		revisions: LoreRevision[]; files: LoreFileInfo[]; channelId: number;
		getToken: () => string; isActive: () => boolean; initialPath?: string; onBack?: () => void;
	} = $props();
	let query = $state('');
	let selectedHash = $state<string | null>(null);
	let selected = $derived(revisions.find(item => item.hash === selectedHash) ?? null);
	let path = $state('');
	let pathHistory = $state<LoreRevision[]>([]);
	let from = $state('');
	let to = $state('');
	let busy = $state(false);
	let error = $state('');
	let compared = $state(false);
	let diff = $state<string | null>(null);
	let images = $state<{ before: string; after: string } | null>(null);
	let mode = $state<'unified' | 'side-by-side'>('unified');
	const requests = new SelectionEpoch();
	let ordered = $derived(newestFirst(revisions));
	let visible = $derived(ordered.filter(item => `${item.message} ${item.hash} ${$revisionAuthor(item)}`.toLowerCase().includes(query.toLowerCase())));
	let detail = $derived(selected ? revisionSummary(selected.message) : null);
	$effect(() => {
		const requested = initialPath;
		if (requested) untrack(() => { path = requested; void loadPath(); });
	});
	onDestroy(() => requests.dispose());
	function clearComparison() { requests.begin(); busy = false; error = ''; compared = false; diff = null; images = null; }
	function selectRevision(revision: LoreRevision) { selectedHash = revision.hash; }
	function pathChanged() { clearComparison(); pathHistory = []; from = ''; to = ''; }
	async function loadPath() {
		clearComparison(); pathHistory = []; from = ''; to = '';
		const requestedPath = path.trim(); if (!requestedPath) return;
		const request = requests.begin(); busy = true;
		try {
			const result = newestFirst(await getLoreFileHistory(getToken(), channelId, requestedPath)).filter(item => !!item.hash);
			if (!isActive() || !requests.current(request)) return;
			pathHistory = result; to = result[0]?.hash ?? ''; from = result[1]?.hash ?? '';
			if (!result.length) error = $_('lore_history.no_history');
		} catch (e) { if (isActive() && requests.current(request)) error = e instanceof Error ? e.message : $_('lore_history.err_history'); }
		finally { if (requests.current(request)) busy = false; }
	}
	async function compare() {
		if (busy || !from || !to || from === to) return;
		const request = requests.begin(); busy = true; error = ''; diff = null; images = null; compared = false;
		const requestedPath = path.trim(), before = from, after = to;
		try {
			const token = getToken(), kind = previewKind(requestedPath);
			if (kind === 'image') {
				const [a, b] = await Promise.all([getSignedLoreUrl(token, channelId, requestedPath, before), getSignedLoreUrl(token, channelId, requestedPath, after)]);
				if (isActive() && requests.current(request)) images = { before: a, after: b };
			} else if (kind === 'text') {
				const result = await getLoreFileDiff(token, channelId, requestedPath, before, after);
				if (isActive() && requests.current(request)) diff = result;
			}
			if (isActive() && requests.current(request)) compared = true;
		} catch (e) { if (isActive() && requests.current(request)) error = e instanceof Error ? e.message : $_('lore_history.err_compare'); }
		finally { if (requests.current(request)) busy = false; }
	}
	async function download(revision: string) {
		const requestedPath = path.trim();
		try {
			const url = await getSignedLoreUrl(getToken(), channelId, requestedPath, revision);
			if (!isActive() || path.trim() !== requestedPath) return;
			const anchor = document.createElement('a'); anchor.href = url; anchor.download = requestedPath.split('/').pop() ?? 'revision'; anchor.rel = 'noopener'; anchor.click();
		} catch (e) { if (isActive()) error = e instanceof Error ? e.message : $_('lore_history.err_download'); }
	}
	const versions = $derived(pathHistory.map(revision => ({ value: revision.hash, label: `${formatRevisionTime(revision.timestamp)} · ${revision.hash.slice(0, 8)}` })));
</script>

<div class="hb">
	<LoadLine active={busy} label={$_('lore_history.loading_compare')} class="hb-load" />
	<header class="hb-top">
		{#if onBack}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={onBack}><Icon name="arrowLeft" size={16} />{$_('lore_project.back_to_commits')}</button>{/if}
		<form onsubmit={(event) => { event.preventDefault(); void loadPath(); }}>
			<label class="w-field w-field--chrome hb-path"><Icon name="file" /><input autocomplete="off" bind:this={pathField} bind:value={path} oninput={pathChanged} aria-label={$_('lore_history.file_path')} placeholder="docs/README.md" required /></label>
			<button class="w-btn w-btn--sm" disabled={busy || !path.trim()}>{$_('lore_history.load_versions')}</button>
		</form>
		<ValueSuggestions field={pathField} choices={files.map(file => file.path)} label={$_('lore_history.file_path')} minimum={0} limit={100} />
	</header>
	<section class="hb-list" aria-label={$_('lore_history.aria_list')}>
		<label class="w-field w-field--chrome"><Icon name="search" /><input type="search" bind:value={query} aria-label={$_('lore_history.search_sr')} placeholder={$_('lore_history.search_placeholder')} /></label>
		{#each visible as revision (revision.hash)}
			<button type="button" class="hb-row" aria-pressed={selected === revision} onclick={() => selectRevision(revision)}>
				<strong>{revisionSummary(revision.message).title}</strong>
				<span>{$revisionAuthor(revision)}{' · '}{formatRevisionTime(revision.timestamp)}</span>
			</button>
		{:else}<p>{query ? $_('lore_history.no_match') : $_('lore_history.no_revisions')}</p>{/each}
	</section>
	<section class="hb-detail" aria-label={$_('lore_history.aria_detail')}>
		{#if selected && detail}
			<header class="hb-what"><h2>{detail.title}</h2><p>{$revisionAuthor(selected)}{' · '}{formatRevisionTime(selected.timestamp)}</p><code>{selected.hash || $_('lore_history.revision_id_unavailable')}</code>{#if detail.detail}<p class="hb-message">{detail.detail}</p>{/if}</header>
		{/if}
		{#if error}<Notice title={error} />{/if}
		{#if pathHistory.length}
			<div class="hb-pick">
				<label><span>{$_('lore_history.before')}</span><Select ariaLabel={$_('lore_history.before')} placeholder={$_('lore_history.choose_version')} options={versions} bind:value={from} onchange={clearComparison} /></label>
				<label><span>{$_('lore_history.after')}</span><Select ariaLabel={$_('lore_history.after')} placeholder={$_('lore_history.choose_version')} options={versions} bind:value={to} onchange={clearComparison} /></label>
				<button type="button" class="w-btn w-btn--primary" disabled={busy || !from || !to || from === to} onclick={() => void compare()}>{$_('lore_history.compare')}</button>
			</div>
			{#if pathHistory.length === 1}<p>{$_('lore_history.one_version')}</p>{/if}
		{:else if !busy && !error && !selected}<EmptyState icon="history" title={$_('lore_history.compare_file')} text={$_('lore_history.compare_help')} />{/if}
		{#if compared}
			<div class="hb-result">
				{#if images}<LoreImageCompare before={images.before} after={images.after} beforeLabel={$_('lore_history.before_label', { values: { hash: from.slice(0, 8) } })} afterLabel={$_('lore_history.after_label', { values: { hash: to.slice(0, 8) } })} />
				{:else if diff !== null}{#if diff}<LoreDiffViewer {diff} {mode} onModeChange={(value) => mode = value} filePath={path} />{:else}<p>{$_('lore_history.no_text_diff')}</p>{/if}
				{:else}<p>{$_('lore_history.binary')}</p>{/if}
			</div>
			<div class="hb-get"><button type="button" class="w-btn w-btn--sm" onclick={() => void download(from)}>{$_('lore_history.dl_before')}</button><button type="button" class="w-btn w-btn--sm" onclick={() => void download(to)}>{$_('lore_history.dl_after')}</button></div>
		{/if}
	</section>
</div>

<style>
	.hb { position: relative; display: grid; grid-template: auto minmax(0, 1fr) / minmax(240px, 32%) minmax(0, 1fr); height: 100%; min-height: 0; }
	.hb > :global(.hb-load) { position: absolute; z-index: 1; inset: 0 0 auto; }
	.hb-top { display: flex; flex-wrap: wrap; grid-column: 1 / -1; align-items: center; gap: 8px 16px; min-height: 44px; padding: 6px 12px; border-bottom: var(--w-bw) solid var(--w-line); }
	.hb-top form { display: flex; align-items: center; flex: 1; gap: 8px; min-width: 240px; }
	.hb-path { flex: 1; max-width: 420px; height: 32px; }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.hb-list { min-height: 0; overflow-y: auto; border-inline-end: var(--w-bw) solid var(--w-line); }
	.hb-list > label { width: auto; margin: 10px 12px; }
	.hb-list > p { padding: 8px 16px; }
	.hb-row { display: grid; gap: 2px; width: 100%; margin: 0; padding: 9px 16px; border: 0; border-top: var(--w-bw) solid var(--w-line); background: none; color: var(--w-text); text-align: start; cursor: pointer; }
	.hb-row:is(:hover, [aria-pressed='true']) { background: var(--w-raise); }
	.hb-row:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.hb-row strong { font: var(--w-t-label); overflow-wrap: anywhere; }
	.hb-row span { color: var(--w-mute); font: var(--w-t-caption); }
	.hb-detail { display: flex; flex-direction: column; gap: 16px; min-width: 0; min-height: 0; padding: 20px 24px 32px; overflow-y: auto; }
	.hb-what { display: grid; gap: 4px; padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
	.hb-what h2 { margin: 0; font: var(--w-t-heading); overflow-wrap: anywhere; }
	.hb-what code { color: var(--w-faint); font: var(--w-t-mono); overflow-wrap: anywhere; }
	.hb-what .hb-message { max-width: 72ch; margin-top: 8px; font: var(--w-t-ui); white-space: pre-wrap; }
	.hb-pick { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }
	.hb-pick label { display: grid; gap: 6px; font: var(--w-t-label-sm); }
	.hb-result { min-height: 240px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); overflow: hidden; }
	.hb-result > p { padding: 16px; }
	.hb-get { display: flex; flex-wrap: wrap; gap: 8px; }
	@container (max-width: 850px) {
		.hb { grid-template: auto minmax(120px, 34%) minmax(0, 1fr) / minmax(0, 1fr); }
		.hb-list { border-inline-end: 0; border-bottom: var(--w-bw) solid var(--w-line); }
	}
</style>
