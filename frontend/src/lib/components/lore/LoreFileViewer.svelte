<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import type { LoreFileInfo } from '$lib/api/lore';
	import { LoreConflictError, downloadLoreFileText, getSignedLoreUrl, saveLoreFileContent } from '$lib/api/lore';
	import { renderLoreDocument } from '$lib/lore/documentMarkdown';
	import { flowMaps } from '$lib/flow/show';
	import { formatBytes, SelectionEpoch } from '$lib/lore/workspacePresentation';
	import { isMarkdownPath } from '$lib/lore/readmeDefault';
	import { EditorState, RangeSetBuilder, type Extension } from '@codemirror/state';
	import { Decoration, EditorView, keymap, lineNumbers } from '@codemirror/view';
	import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
	import { codeTheme } from '$lib/editor/codeTheme';
	import { javascript } from '@codemirror/lang-javascript';
	import { json } from '@codemirror/lang-json';
	import { markdown } from '@codemirror/lang-markdown';
	import { python } from '@codemirror/lang-python';
	import { rust } from '@codemirror/lang-rust';
	import { cpp } from '@codemirror/lang-cpp';
	import { css } from '@codemirror/lang-css';
	import { html } from '@codemirror/lang-html';
	import { java } from '@codemirror/lang-java';
	import { go } from '@codemirror/lang-go';
	import { confirmAction as ask } from '$lib/confirm';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { styleNonce } from '$lib/styleNonce';

	interface Props {
		filePath: string; fileContent: string | null; fileInfo: LoreFileInfo | null; loading: boolean;
		onClose: () => void; mediaUrl?: string | null; canEdit?: boolean; token?: string; channelId?: number;
		onSaved?: () => void; onDirtyChange?: (dirty: boolean) => void; actions?: Snippet;
		/**
		 * The host draws the file's name, Download and Close in its own header (the Files page does),
		 * so this one keeps only the reading tools. Read-only hosts only: with `canEdit` the viewer's
		 * own Close is what guards unsaved edits.
		 */
		hostedHeader?: boolean;
		/** Lines a post asked people to look at: scrolled into view and tinted. */
		highlightLines?: { start: number; end: number } | null;
		/** Called with the selected 1-based line range when the reader asks for a link to it. */
		onLinkLines?: (start: number, end: number) => void;
	}
	let { filePath, fileContent, fileInfo, loading, onClose, mediaUrl = null, canEdit = false, token, channelId, onSaved, onDirtyChange, actions, hostedHeader = false, highlightLines = null, onLinkLines }: Props = $props();
	let viewer = $state<HTMLElement>();
	let expanded = $state(false);
	async function toggleFullscreen() { try { if (document.fullscreenElement === viewer) await document.exitFullscreen(); else await viewer?.requestFullscreen(); } catch { error = $_('lore_viewer.fullscreen_unavailable'); } }
	let mode = $state<'read' | 'source' | 'edit'>('read');
	let host = $state<HTMLDivElement>();
	let editor: EditorView | undefined;
	let draft = $state('');
	let baseline = $state('');
	let baselineEtag = $state<string | null>(null);
	let savedContent = $state<string | null>(null);
	let busy = $state(false);
	let error = $state('');
	let notice = $state('');
	let submittedContent = $state<string | null>(null);
	let conflict = $state<{ currentEtag: string | null } | null>(null);
	const requests = new SelectionEpoch();
	let source = $derived(savedContent ?? fileContent);
	let isMarkdown = $derived(isMarkdownPath(filePath));
	let readable = $derived(isMarkdown && source !== null && source.length <= 512 * 1024 && !highlightLines);
	let editable = $derived(canEdit && !!token && channelId !== undefined && source !== null && (fileInfo?.size ?? source.length) <= 1024 * 1024);
	let dirty = $derived(mode === 'edit' && draft !== baseline && draft !== submittedContent);
	$effect(() => { const value = dirty || busy; untrack(() => onDirtyChange?.(value)); });
	$effect(() => { void filePath; requests.begin(); mode = 'read'; savedContent = null; error = ''; notice = ''; busy = false; conflict = null; submittedContent = null; draft = ''; baseline = ''; baselineEtag = null; });
	onDestroy(() => { requests.dispose(); onDirtyChange?.(false); });

	function language(path: string): Extension | null {
		const extension = path.split('.').pop()?.toLowerCase();
		switch (extension) {
			case 'js': case 'mjs': case 'cjs': return javascript();
			case 'jsx': return javascript({ jsx: true });
			case 'ts': return javascript({ typescript: true });
			case 'tsx': return javascript({ typescript: true, jsx: true });
			case 'json': return json(); case 'md': case 'markdown': return markdown();
			case 'py': return python(); case 'rs': return rust();
			case 'c': case 'cpp': case 'cc': case 'h': case 'hpp': return cpp();
			case 'css': return css(); case 'html': case 'htm': case 'svelte': case 'vue': case 'xml': return html();
			case 'java': return java(); case 'go': return go(); default: return null;
		}
	}
	$effect(() => {
		const node = host;
		const content = source;
		const path = filePath;
		const editing = mode === 'edit';
		if (!node || content === null || (mode === 'read' && readable)) return;
		const extensions: Extension[] = [lineNumbers(), codeTheme, EditorView.lineWrapping,
			EditorState.readOnly.of(!editing), EditorView.editable.of(editing)];
		const grammar = language(path); if (grammar) extensions.push(grammar);
		const range = untrack(() => highlightLines);
		if (range && !editing) {
			const doc = EditorState.create({ doc: content }).doc;
			const builder = new RangeSetBuilder<Decoration>();
			const from = Math.min(Math.max(1, range.start), doc.lines), to = Math.min(range.end, doc.lines);
			for (let n = from; n <= to; n++) builder.add(doc.line(n).from, doc.line(n).from, Decoration.line({ class: 'cm-linked-line', attributes: { style: 'background: color-mix(in srgb, var(--w-sig, #d6ad5f) 18%, transparent); box-shadow: inset 2px 0 0 var(--w-sig, #d6ad5f);' } }));
			extensions.push(EditorView.decorations.of(builder.finish()));
		}
		if (editing) extensions.push(history(), keymap.of([
			{ key: 'Mod-s', run: () => { void saveRevision(); return true; }, preventDefault: true }, ...defaultKeymap, ...historyKeymap
		]), EditorView.updateListener.of(update => { if (update.docChanged) draft = update.state.doc.toString(); }));
		const view = new EditorView({ parent: node, state: EditorState.create({ doc: untrack(() => editing ? draft : content), extensions: [EditorView.cspNonce.of(styleNonce()), ...extensions] }) });
		editor = view;
		if (range && !editing) {
			const line = view.state.doc.line(Math.min(Math.max(1, range.start), view.state.doc.lines));
			requestAnimationFrame(() => view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 48 }) }));
		}
		return () => { view.destroy(); if (editor === view) editor = undefined; };
	});

	async function enterEdit() {
		if (!editable || !token || channelId === undefined || busy) return;
		const request = requests.begin(); busy = true; error = ''; notice = '';
		try {
			const result = await downloadLoreFileText(token, channelId, filePath);
			if (!requests.current(request)) return;
			if (result.content.length > 1024 * 1024) throw new Error($_('lore_viewer.too_large_editor'));
			submittedContent = null; baseline = result.content; draft = result.content; baselineEtag = result.etag; conflict = null; mode = 'edit';
		} catch (e) { if (requests.current(request)) error = e instanceof Error ? e.message : $_('lore_viewer.open_editor_failed'); }
		finally { if (requests.current(request)) busy = false; }
	}
	async function saveRevision(replaceConflict = false) {
		if (!token || channelId === undefined || busy || mode !== 'edit' || !editor || (!dirty && !conflict)) return;
		if (replaceConflict && !(await ask({ title: $_('lore_viewer.replace_confirm'), confirm: $_('lore_viewer.replace_now'), cancel: $_('common.cancel'), danger: true }))) return;
		if (busy || !editor) return;
		const content = editor.state.doc.toString();
		const expected = replaceConflict ? conflict?.currentEtag ?? null : baselineEtag;
		const request = requests.begin(); busy = true; error = ''; notice = '';
		try {
			const result = await saveLoreFileContent(token, channelId, filePath, content, expected, `Edit ${filePath} in Wabi`);
			if (!requests.current(request)) return;
			if (result.pending_review) {
				notice = $_('lore_viewer.submitted_review');
				submittedContent = content; // Avoid resubmitting the same bytes; keep the official baseline unchanged.
			} else {
				baseline = content; baselineEtag = result.etag ?? baselineEtag; savedContent = content;
				notice = result.wdbRecorded === false ? $_('lore_viewer.record_failed') : $_('lore_viewer.revision_saved');
			}
			conflict = null; onSaved?.();
		} catch (e) {
			if (!requests.current(request)) return;
			if (e instanceof LoreConflictError) conflict = { currentEtag: e.currentEtag };
			else error = e instanceof Error ? e.message : $_('lore_viewer.save_failed');
		} finally { if (requests.current(request)) busy = false; }
	}
	const mayDiscard = (title: string) => ask({ title, confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true });
	async function finishEditing() {
		if (busy || (dirty && !(await mayDiscard($_('lore_viewer.discard_confirm'))))) return;
		mode = 'read'; conflict = null; error = '';
	}
	function linkSelectedLines() {
		if (!editor || !onLinkLines) return;
		const { from, to } = editor.state.selection.main;
		const doc = editor.state.doc;
		const start = doc.lineAt(from).number;
		// A selection that ends at the very start of a line does not include that line.
		const end = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to).number;
		onLinkLines(start, Math.max(start, end));
	}
	async function close() { if (!busy && (!dirty || await mayDiscard($_('lore_viewer.discard_close_confirm')))) onClose(); }
	async function download() {
		if (!token || channelId === undefined) return;
		const request = filePath;
		try {
			const url = await getSignedLoreUrl(token, channelId, request);
			if (request !== filePath) return;
			const anchor = document.createElement('a'); anchor.href = url; anchor.download = filePath.split('/').pop() ?? 'file'; anchor.rel = 'noopener'; anchor.click();
		} catch (e) { error = e instanceof Error ? e.message : $_('lore_project.download_failed'); }
	}
</script>

<svelte:window onbeforeunload={(event) => { if (dirty || busy) { event.preventDefault(); event.returnValue = ''; } }} />
<svelte:document onfullscreenchange={() => expanded = document.fullscreenElement === viewer} />
<section bind:this={viewer} class="lore-file-viewer" aria-label={$_('lore_viewer.file_label', { values: { path: filePath } })}>
	<LoadLine active={loading || busy} label={$_('lore_viewer.loading_file')} class="viewer-load" />
	<header class="viewer-header" class:hosted={hostedHeader}>
		{#if !hostedHeader}<div class="viewer-filename"><span title={filePath}>{filePath}</span>{#if fileInfo}<small>{formatBytes(fileInfo.size)}</small>{/if}</div>{/if}
		<div class="viewer-actions">
			{#if mode === 'edit'}
				<span class="viewer-save-state">{dirty ? $_('lore_viewer.unsaved_edits') : submittedContent === draft ? $_('lore_viewer.submitted_review_state') : $_('lore_viewer.no_unsaved')}</span>
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => void finishEditing()}>{dirty ? $_('lore_viewer.discard_edits') : $_('login.wizard.step_done')}</button>
				<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={busy || !dirty || !!conflict} onclick={() => void saveRevision()}>{busy ? $_('lore_viewer.saving') : $_('lore_viewer.save_revision')}</button>
			{:else}
				{#if onLinkLines && source !== null && !(mode === 'read' && readable)}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={linkSelectedLines} title={$_('lore_viewer.link_lines_title')}>{$_('lore_viewer.link_lines')}</button>{/if}
				{#if source !== null}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void navigator.clipboard.writeText(source!).then(() => notice = $_('lore_viewer.content_copied')).catch(() => error = $_('lore_viewer.copy_failed'))}>{$_('lore_viewer.copy')}</button>{/if}
				{#if readable}<button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-pressed={mode === 'source'} onclick={() => mode = mode === 'source' ? 'read' : 'source'}>{mode === 'source' ? $_('lore_viewer.read_document') : $_('lore_viewer.view_source')}</button>{/if}
				{#if editable}<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void enterEdit()}>{busy ? $_('lore_viewer.opening') : $_('office.editor.edit')}</button>{/if}
			{/if}
			<button type="button" class="w-ibtn w-ibtn--sm viewer-fullscreen" onclick={toggleFullscreen} aria-label={expanded ? $_('lore_viewer.exit_fullscreen') : $_('lore_viewer.fullscreen')} title={expanded ? $_('lore_viewer.exit_fullscreen') : $_('lore_viewer.fullscreen')}><Icon name={expanded ? 'collapse' : 'expand'} size={16} /></button>
			{#if actions}{@render actions()}{/if}
			{#if !hostedHeader}
				{#if !actions}<button type="button" class="w-ibtn w-ibtn--sm" onclick={() => void download()} aria-label={$_('lore_viewer.download_this')} title={$_('lore_viewer.download_this')}><Icon name="download" size={16} /></button>{/if}
				<button type="button" class="w-ibtn w-ibtn--sm" onclick={() => void close()} disabled={busy} aria-label={$_('lore_viewer.close_file')} title={$_('lore_viewer.close_file')}><Icon name="x" size={16} /></button>
			{/if}
		</div>
	</header>
	{#if error}<Notice class="viewer-bar" title={error} />{/if}
	{#if notice}<Notice class="viewer-bar" tone="info" title={notice} ondismiss={() => notice = ''} dismissLabel={$_('common.dismiss')} />{/if}
	{#if conflict}
		<Notice class="viewer-bar" tone="warn" title={$_('lore_viewer.changed_strong')} text={$_('lore_viewer.edits_not_published')}>
			{#snippet actions()}
				<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void saveRevision(true)}>{$_('lore_viewer.replace_server')}</button>
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => { conflict = null; }}>{$_('lore_viewer.keep_editing')}</button>
			{/snippet}
		</Notice>
	{/if}
	<div class="viewer-body">
		{#if loading}<span class="sr-only" role="status">{$_('lore_viewer.loading_file')}</span>
		{:else if mediaUrl}<div class="viewer-image"><img src={mediaUrl} alt={filePath} /></div>
		{:else if source === null}<div class="viewer-empty"><EmptyState icon="file" as="h3" title={$_('lore_viewer.preview_unavailable')} text={$_('lore_viewer.preview_download_body')} action={$_('lore_project.download_file')} onaction={() => void download()} /></div>
		{:else if mode === 'read' && readable}<article class="lore-document" use:flowMaps={{ html: source, mode: 'page' }}>{@html renderLoreDocument(source)}</article>
		{:else}<div class="viewer-editor" bind:this={host}></div>{/if}
	</div>
</section>

<style>
	.lore-file-viewer { position: relative; display: flex; flex-direction: column; height: 100%; min-width: 0; min-height: 0; background: var(--w-bg); color: var(--w-text); }
	.lore-file-viewer:fullscreen { width: 100vw; height: 100vh; }
	.lore-file-viewer > :global(.viewer-load) { position: absolute; z-index: 1; inset: 0 0 auto; }
	.lore-file-viewer > :global(.viewer-bar) { flex: none; margin: 12px 16px 0; }
	.viewer-header { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; min-height: 44px; padding: 6px 12px 6px 16px; border-bottom: var(--w-bw) solid var(--w-line); }
	/* Hosted (the Files page): the page names the file, so only the reading tools remain. */
	.viewer-header.hosted { justify-content: flex-end; }
	.viewer-filename { display: flex; flex: 1; align-items: baseline; gap: 10px; min-width: 120px; font: var(--w-t-mono); }
	.viewer-filename span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	small, .viewer-save-state { flex: none; color: var(--w-faint); font: var(--w-t-micro); }
	.viewer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
	.viewer-body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
	.viewer-editor { height: 100%; min-height: 240px; }
	.viewer-empty { padding: 32px 24px; }
	.viewer-image { display: grid; place-items: center; box-sizing: border-box; min-height: 100%; padding: 24px; background: var(--w-sink); }
	.viewer-image img { max-width: 100%; max-height: 70vh; object-fit: contain; }
	.lore-document { box-sizing: border-box; max-width: 76ch; margin: 0 auto; padding: 32px 24px 56px; font: var(--w-t-read); overflow-wrap: anywhere; }
	.lore-document :global(:is(h1, h2, h3)) { font-family: var(--w-serif); font-weight: 600; line-height: 1.25; }
	.lore-document :global(h1) { margin: 0 0 0.8em; font-size: calc(28px * var(--w-fs)); }
	.lore-document :global(h2) { margin: 1.7em 0 0.6em; padding-bottom: 0.35em; border-bottom: var(--w-bw) solid var(--w-line); font-size: calc(21px * var(--w-fs)); }
	.lore-document :global(h3) { margin: 1.4em 0 0.5em; font-size: calc(17px * var(--w-fs)); }
	.lore-document :global(:is(p, ul, ol)) { margin: 0 0 1em; }
	.lore-document :global(:is(ul, ol)) { padding-inline-start: 1.4em; }
	.lore-document :global(li) { margin: 0.25em 0; }
	.lore-document :global(a) { color: var(--w-accent); text-decoration: underline; text-underline-offset: 3px; }
	.lore-document :global(code) { padding: 1px 4px; border-radius: var(--radius-sm); background: var(--w-lift); font-family: var(--w-mono); font-size: 0.88em; }
	.lore-document :global(pre) { padding: 14px 16px; overflow: auto; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); font: var(--w-t-mono); line-height: 1.55; white-space: pre; }
	.lore-document :global(pre code) { padding: 0; background: none; font-size: inherit; }
	.lore-document :global(blockquote) { margin: 1.2em 0; padding: 0.1em 1.2em; border-inline-start: 2px solid var(--w-sig); color: var(--w-mute); }
	.lore-document :global(table) { display: block; width: max-content; max-width: 100%; margin: 1.3em 0; overflow-x: auto; border-collapse: collapse; font: var(--w-t-ui); }
	.lore-document :global(:is(th, td)) { padding: 8px 14px 8px 0; border-bottom: var(--w-bw) solid var(--w-line); text-align: start; vertical-align: top; }
	.lore-document :global(th) { color: var(--w-mute); font: var(--w-t-label-sm); }
	@media (max-width: 640px) {
		/* The page already fills a phone, and browsers do not reliably fullscreen an element there. */
		.viewer-fullscreen { display: none; }
		.viewer-filename { flex-basis: 100%; }
		.lore-document { padding: 20px 16px 40px; }
	}
</style>
