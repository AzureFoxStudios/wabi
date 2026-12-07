<!--
	Commit log (Fork / GitHub Desktop style): the list of revisions on top, the selected revision below
	with its message, author and changed files, and a diff or image comparison per file.

	What each revision changed comes from Wabi's own change feed, which records every upload and delete
	made through Wabi with the revision it produced. Revisions Wabi did not record per file (snapshots,
	imports, commits made with the lore program directly) say so instead of showing an empty list.
	The graph has one lane: the server does not report revision parents yet.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy } from 'svelte';
	import { currentUser, users, serverMembers } from '$lib/socket';
	import { resolveUserDisplayName } from '$lib/localNicknames';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { getLoreChanges, getLoreFileHistory, getLoreFileDiff, getSignedLoreUrl, type LoreRevision, type LoreChangeEntry } from '$lib/api/lore';
	import { newestFirst, revisionSummary, revisionTime, formatRevisionTime, previewKind, SelectionEpoch } from '$lib/lore/workspacePresentation';
	import LoreDiffViewer from './LoreDiffViewer.svelte';
	import LoreImageCompare from './LoreImageCompare.svelte';

	let { revisions, branch = 'main', channelId, getToken, isActive, onOpenFile, onFileHistory }: {
		revisions: LoreRevision[]; branch?: string; channelId: number;
		getToken: () => string; isActive: () => boolean;
		onOpenFile?: (path: string) => void; onFileHistory?: (path: string) => void;
	} = $props();

	let query = $state('');
	let selectedHash = $state<string | null>(null);
	let pane = $state<'commit' | 'changes'>('commit');
	let feed = $state<LoreChangeEntry[] | null>(null);
	let feedError = $state('');
	let selectedPath = $state<string | null>(null);
	let diffBusy = $state(false);
	let diffError = $state('');
	let diff = $state<string | null>(null);
	let images = $state<{ before: string | null; after: string | null } | null>(null);
	let note = $state('');
	let mode = $state<'unified' | 'side-by-side'>('unified');
	let split = $state(52);
	let listEl = $state<HTMLElement | null>(null);
	const requests = new SelectionEpoch();
	onDestroy(() => requests.dispose());

	let ordered = $derived(newestFirst(revisions));
	let visible = $derived(ordered.filter((r) => `${r.message} ${r.hash} ${author(r)}`.toLowerCase().includes(query.trim().toLowerCase())));
	let selected = $derived(ordered.find((r) => r.hash === selectedHash) ?? null);
	let summary = $derived(selected ? revisionSummary(selected.message) : null);
	let byRevision = $derived.by(() => {
		const map = new Map<string, { path: string; action: string }[]>();
		for (const entry of feed ?? []) {
			if (!entry.revision || !entry.path || entry.action === 'snapshot' || entry.path.startsWith('*')) continue;
			const list = map.get(entry.revision) ?? [];
			if (!list.some((item) => item.path === entry.path)) list.push({ path: entry.path, action: entry.action });
			map.set(entry.revision, list);
		}
		return map;
	});
	let changed = $derived(selected ? byRevision.get(selected.hash) ?? null : null);

	$effect(() => { if (!selectedHash && ordered.length) selectedHash = ordered[0].hash; });
	$effect(() => { void channelId; void loadFeed(); });

	async function loadFeed() {
		feedError = '';
		try {
			const result = await getLoreChanges(getToken(), channelId, 0);
			if (isActive()) feed = result.changes;
		} catch (e) { if (isActive()) { feed = []; feedError = e instanceof Error ? e.message : String(e); } }
	}
	function author(revision: LoreRevision) {
		const id = revision.authorId;
		// You, then people online, then the server's member list: whichever knows this id first.
		const user = id ? [$currentUser, ...$users, ...$serverMembers].find((member) => member?.dbUserId === id) : undefined;
		if (user) return resolveUserDisplayName(user, revision.authorName ?? $_('lore_log.unknown_author', { values: { id } }));
		if (revision.authorName) return revision.authorName;
		return id ? $_('lore_log.unknown_author', { values: { id } }) : $_('lore_history.author_unavailable');
	}
	function initial(name: string) { return (name.trim()[0] ?? '?').toUpperCase(); }
	function shortTime(value: number) {
		const millis = revisionTime(value);
		return millis === null ? '' : new Date(millis).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
	}
	function select(hash: string) {
		if (hash === selectedHash) return;
		selectedHash = hash; selectedPath = null; clearDiff();
	}
	function clearDiff() { requests.begin(); diff = null; images = null; note = ''; diffError = ''; diffBusy = false; }
	function onKey(event: KeyboardEvent) {
		if (!['ArrowDown', 'ArrowUp'].includes(event.key) || !visible.length) return;
		event.preventDefault();
		const index = Math.max(0, visible.findIndex((r) => r.hash === selectedHash));
		const next = visible[Math.min(visible.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))];
		select(next.hash);
		listEl?.querySelector<HTMLElement>(`[data-hash="${next.hash}"]`)?.scrollIntoView({ block: 'nearest' });
	}
	async function showFile(path: string, action: string) {
		if (!selected) return;
		pane = 'changes'; selectedPath = path; clearDiff();
		const request = requests.begin(), revision = selected.hash, kind = previewKind(path);
		if (action === 'delete') { note = $_('lore_log.deleted_here'); return; }
		diffBusy = true;
		try {
			const token = getToken();
			const history = newestFirst(await getLoreFileHistory(token, channelId, path)).filter((r) => !!r.hash);
			const at = history.findIndex((r) => r.hash === revision);
			const previous = at >= 0 ? history[at + 1]?.hash ?? null : null;
			if (!isActive() || !requests.current(request)) return;
			if (kind === 'image') {
				const [before, after] = await Promise.all([
					previous ? getSignedLoreUrl(token, channelId, path, previous) : Promise.resolve(null),
					getSignedLoreUrl(token, channelId, path, revision)
				]);
				if (isActive() && requests.current(request)) images = { before, after };
			} else if (kind === 'text') {
				if (!previous) { note = $_('lore_log.new_file'); return; }
				const result = await getLoreFileDiff(token, channelId, path, previous, revision);
				if (isActive() && requests.current(request)) { diff = result; if (!result) note = $_('lore_log.no_text_change'); }
			} else note = previous ? $_('lore_log.binary_changed') : $_('lore_log.binary_new');
		} catch (e) { if (isActive() && requests.current(request)) diffError = e instanceof Error ? e.message : String(e); }
		finally { if (requests.current(request)) diffBusy = false; }
	}
	function actionLabel(action: string) { return $_(action === 'delete' ? 'lore_log.action_deleted' : 'lore_log.action_changed'); }
	function startResize(event: PointerEvent) {
		const host = (event.currentTarget as HTMLElement).parentElement!;
		const rect = host.getBoundingClientRect();
		const move = (e: PointerEvent) => { split = Math.min(80, Math.max(20, ((e.clientY - rect.top) / rect.height) * 100)); };
		const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
		window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
	}
	function resizeKey(event: KeyboardEvent) {
		if (event.key === 'ArrowUp') { split = Math.max(20, split - 4); event.preventDefault(); }
		if (event.key === 'ArrowDown') { split = Math.min(80, split + 4); event.preventDefault(); }
	}
</script>

<div class="cl" style:--cl-split={`${split}%`}>
	<div class="cl-top">
		<div class="cl-filter">
			<input class="w-field" type="search" bind:value={query} placeholder={$_('lore_log.filter_placeholder')} aria-label={$_('lore_log.filter_placeholder')} />
			<span class="cl-count">{$_('lore_log.revision_count', { values: { count: visible.length } })}</span>
		</div>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div class="cl-list" role="listbox" tabindex="0" aria-label={$_('lore_log.list_label')} aria-activedescendant={selectedHash ? `cl-${selectedHash}` : undefined} onkeydown={onKey} bind:this={listEl}>
			{#each visible as revision, index (revision.hash)}
				{@const name = author(revision)}
				<div id={`cl-${revision.hash}`} data-hash={revision.hash} class="cl-row" role="option" tabindex="-1" aria-selected={revision.hash === selectedHash} onclick={() => select(revision.hash)} onkeydown={() => {}}>
					<span class="cl-graph" class:first={index === 0} class:last={index === visible.length - 1} aria-hidden="true"><span class="cl-node"></span></span>
					<span class="cl-message">
						{#if index === 0 && !query}<span class="cl-chip">{branch}</span>{/if}
						<span class="cl-title">{revisionSummary(revision.message).title}</span>
					</span>
					<span class="cl-author"><span class="cl-stamp" aria-hidden="true">{initial(name)}</span><span class="cl-name">{name}</span></span>
					<span class="cl-hash">{revision.hash.slice(0, 7)}</span>
					<span class="cl-time">{shortTime(revision.timestamp)}</span>
				</div>
			{:else}
				<p class="cl-empty">{query ? $_('lore_log.no_match') : $_('lore_log.no_revisions')}</p>
			{/each}
		</div>
	</div>

	<!-- A focusable separator is how ARIA describes a draggable splitter; arrows resize it. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div class="cl-resize" role="separator" aria-orientation="horizontal" aria-label={$_('lore_log.resize')} aria-valuenow={Math.round(split)} aria-valuemin="20" aria-valuemax="80" tabindex="0" onpointerdown={startResize} onkeydown={resizeKey}></div>

	<div class="cl-detail">
		{#if selected && summary}
			<div class="cl-tabs" role="tablist">
				<button role="tab" aria-selected={pane === 'commit'} onclick={() => pane = 'commit'}>{$_('lore_log.tab_commit')}</button>
				<button role="tab" aria-selected={pane === 'changes'} onclick={() => pane = 'changes'}>{$_('lore_log.tab_changes')}{#if changed}<span class="w-count">{changed.length}</span>{/if}</button>
			</div>
			{#if pane === 'commit'}
				<div class="cl-commit" role="tabpanel">
					<dl class="cl-facts">
						<dt>{$_('lore_log.author')}</dt><dd><span class="cl-stamp" aria-hidden="true">{initial(author(selected))}</span>{author(selected)}</dd>
						<dt>{$_('lore_log.date')}</dt><dd>{formatRevisionTime(selected.timestamp)}</dd>
						<dt>{$_('lore_log.revision')}</dt><dd><code>{selected.hash}</code><button class="w-btn w-btn--sm w-btn--quiet" onclick={() => void copyToClipboard(selected!.hash)}>{$_('lore_log.copy')}</button></dd>
					</dl>
					<h3 class="cl-subject">{summary.title}</h3>
					{#if summary.detail}<p class="cl-body">{summary.detail}</p>{/if}
					<h4>{$_('lore_log.files_heading')}</h4>
					{@render fileList()}
				</div>
			{:else}
				<div class="cl-changes" role="tabpanel">
					<div class="cl-files">{@render fileList()}</div>
					<div class="cl-diff">
						{#if !selectedPath}<p class="cl-empty">{$_('lore_log.pick_file')}</p>
						{:else}
							<div class="cl-diff-head">
								<code>{selectedPath}</code>
								<span class="cl-actions">
									{#if onOpenFile}<button class="w-btn w-btn--sm w-btn--quiet" onclick={() => onOpenFile?.(selectedPath!)}>{$_('lore_log.open_file')}</button>{/if}
									{#if onFileHistory}<button class="w-btn w-btn--sm w-btn--quiet" onclick={() => onFileHistory?.(selectedPath!)}>{$_('lore_log.file_history')}</button>{/if}
								</span>
							</div>
							{#if diffBusy}<p class="cl-empty">{$_('lore_log.loading_diff')}</p>
							{:else if diffError}<p class="cl-empty" role="alert">{diffError}</p>
							{:else if images}
								{#if images.before && images.after}<LoreImageCompare before={images.before} after={images.after} beforeLabel={$_('lore_log.before')} afterLabel={$_('lore_log.after')} />
								{:else if images.after}<p class="cl-empty">{$_('lore_log.new_file')}</p><img class="cl-image" src={images.after} alt={selectedPath} />{/if}
							{:else if diff}<LoreDiffViewer {diff} {mode} onModeChange={(value) => mode = value} filePath={selectedPath} />
							{:else if note}<p class="cl-empty">{note}</p>{/if}
						{/if}
					</div>
				</div>
			{/if}
		{:else}
			<p class="cl-empty">{$_('lore_log.no_selection')}</p>
		{/if}
	</div>
</div>

{#snippet fileList()}
	{#if feed === null}<p class="cl-empty">{$_('lore_log.loading_files')}</p>
	{:else if feedError}<p class="cl-empty" role="alert">{$_('lore_log.files_failed')}</p>
	{:else if !changed}<p class="cl-empty">{$_('lore_log.files_unrecorded')}</p>
	{:else}
		<ul class="cl-filelist">
			{#each changed as file (file.path)}
				<li><button class:is-selected={pane === 'changes' && selectedPath === file.path} onclick={() => void showFile(file.path, file.action)}>
					<span class="cl-kind" data-kind={file.action}>{actionLabel(file.action)}</span><span class="cl-path">{file.path}</span>
				</button></li>
			{/each}
		</ul>
	{/if}
{/snippet}

<style>
	.cl { display: grid; grid-template-rows: minmax(120px, var(--cl-split)) 6px minmax(160px, 1fr); height: 100%; min-height: 0; color: var(--w-text, var(--lw-text)); font: var(--w-t-ui, inherit); }
	.cl-top { display: flex; flex-direction: column; min-height: 0; }
	.cl-filter { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: var(--w-bw, 1px) solid var(--w-line, var(--lw-line)); }
	.cl-filter input { max-width: 320px; flex: 1; }
	.cl-count { font: var(--w-t-micro, 400 11px/14px monospace); color: var(--w-faint, var(--lw-muted)); }
	.cl-list { overflow: auto; min-height: 0; flex: 1; outline: none; }
	.cl-list:focus-visible { box-shadow: inset 0 0 0 2px var(--w-accent, var(--lw-accent)); }
	.cl-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) minmax(0, 12rem) 5.5rem 8.5rem; align-items: center; gap: 12px; height: 32px; padding-right: 16px; cursor: default; }
	.cl-row:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.cl-row[aria-selected='true'] { background: var(--w-raise, var(--lw-panel)); }
	.cl-row[aria-selected='true'] .cl-title { font-weight: 500; }
	.cl-graph { position: relative; align-self: stretch; display: grid; place-items: center; }
	.cl-graph::before { content: ''; position: absolute; left: 50%; top: 0; bottom: 0; width: 2px; transform: translateX(-50%); background: var(--w-sig, var(--lw-accent)); }
	.cl-graph.first::before { top: 50%; }
	.cl-graph.last::before { bottom: 50%; }
	.cl-graph.first.last::before { display: none; }
	.cl-node { position: relative; width: 10px; height: 10px; border-radius: 50%; background: var(--w-bg, var(--lw-canvas)); border: 2px solid var(--w-sig, var(--lw-accent)); }
	.cl-message { display: flex; align-items: center; gap: 8px; min-width: 0; }
	.cl-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.cl-chip { flex: none; font: var(--w-t-caption, 500 12px/16px sans-serif); padding: 1px 8px; border-radius: var(--w-pill, 999px); border: var(--w-bw, 1px) solid var(--w-sig, var(--lw-accent)); color: var(--w-text, var(--lw-text)); }
	.cl-author { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--w-mute, var(--lw-muted)); }
	.cl-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.cl-stamp { flex: none; display: inline-grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--w-raise, var(--lw-panel)); color: var(--w-text, var(--lw-text)); font: 500 10px/1 var(--w-sans, sans-serif); }
	.cl-hash, .cl-time { font: var(--w-t-mono, 400 12px/16px monospace); color: var(--w-faint, var(--lw-muted)); white-space: nowrap; }
	.cl-time { text-align: right; }

	.cl-resize { cursor: row-resize; border-top: var(--w-bw, 1px) solid var(--w-line-strong, var(--lw-line)); background: transparent; }
	.cl-resize:hover, .cl-resize:focus-visible { background: color-mix(in srgb, var(--w-accent) 30%, transparent); outline: none; }

	.cl-detail { display: flex; flex-direction: column; min-height: 0; }
	.cl-tabs { display: flex; gap: 4px; padding: 0 16px; border-bottom: var(--w-bw, 1px) solid var(--w-line, var(--lw-line)); }
	.cl-tabs button { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 10px; background: none; border: 0; border-bottom: 2px solid transparent; color: var(--w-mute, var(--lw-muted)); font: var(--w-t-label, 500 14px/20px sans-serif); cursor: pointer; }
	.cl-tabs button[aria-selected='true'] { color: var(--w-text, var(--lw-text)); border-bottom-color: var(--w-sig, var(--lw-accent)); }
	.cl-commit { overflow: auto; padding: 18px 24px 28px; }
	.cl-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 18px; margin: 0 0 18px; }
	.cl-facts dt { font: var(--w-t-kicker, 500 11px/16px monospace); text-transform: uppercase; letter-spacing: 0.08em; color: var(--w-faint, var(--lw-muted)); align-self: center; }
	.cl-facts dd { margin: 0; display: flex; align-items: center; gap: 8px; min-width: 0; }
	.cl-facts code { font: var(--w-t-mono, 400 12px/16px monospace); overflow-wrap: anywhere; }
	.cl-subject { font: var(--w-t-heading, 600 18px/24px serif); margin: 0 0 6px; }
	.cl-body { white-space: pre-wrap; color: var(--w-mute, var(--lw-muted)); margin: 0 0 12px; max-width: 72ch; }
	h4 { font: var(--w-t-kicker, 500 11px/16px monospace); text-transform: uppercase; letter-spacing: 0.08em; color: var(--w-faint, var(--lw-muted)); margin: 18px 0 6px; }
	.cl-changes { display: grid; grid-template-columns: minmax(200px, 30%) minmax(0, 1fr); min-height: 0; flex: 1; }
	.cl-files { overflow: auto; border-right: var(--w-bw, 1px) solid var(--w-line, var(--lw-line)); padding: 6px 0; }
	.cl-diff { overflow: auto; min-width: 0; padding: 0 0 16px; }
	.cl-diff-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 16px; border-bottom: var(--w-bw, 1px) solid var(--w-line, var(--lw-line)); position: sticky; top: 0; background: var(--w-bg, var(--lw-canvas)); z-index: 1; }
	.cl-diff-head code { font: var(--w-t-mono, 400 12px/16px monospace); overflow-wrap: anywhere; }
	.cl-actions { display: flex; gap: 4px; flex: none; }
	.cl-filelist { list-style: none; margin: 0; padding: 0; }
	.cl-filelist button { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr); gap: 10px; align-items: center; width: 100%; min-height: 30px; padding: 0 12px; background: none; border: 0; color: var(--w-text, var(--lw-text)); font: var(--w-t-small, 400 13px/18px sans-serif); text-align: left; cursor: pointer; }
	.cl-filelist button:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.cl-filelist button.is-selected { background: var(--w-raise, var(--lw-panel)); }
	.cl-kind { display: inline-flex; align-items: center; gap: 6px; font: var(--w-t-caption, 500 12px/16px sans-serif); color: var(--w-mute, var(--lw-muted)); }
	.cl-kind::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--w-info, var(--lw-accent)); }
	.cl-kind[data-kind='delete']::before { background: var(--w-danger); }
	.cl-path { overflow-wrap: anywhere; }
	.cl-empty { padding: 16px; color: var(--w-mute, var(--lw-muted)); font: var(--w-t-small, 400 13px/18px sans-serif); margin: 0; }
	.cl-image { max-width: 100%; max-height: 60vh; margin: 0 16px; }

	@container (max-width: 760px) {
		.cl-row { grid-template-columns: 24px minmax(0, 1fr) auto; }
		.cl-author, .cl-hash { display: none; }
		.cl-changes { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
		.cl-files { border-right: 0; border-bottom: var(--w-bw, 1px) solid var(--w-line, var(--lw-line)); max-height: 30vh; }
	}
</style>
