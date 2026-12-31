<!--
	Sheets (design contract §8.8): the library, or one workbook in the office shell.

	- Row A is the editor header (ArtifactShell): no mode segment; ⋯ Export lists each format with
	  what it holds next to Backup and Original file. If something in this spreadsheet has no place in
	  that format, a dialog names it before the file is saved.
	- The editor is SheetsGrid: one toolbar, the formula bar, the grid filling the stage, the sheet
	  tabs. Nothing sits between row A and the toolbar except a notice while something needs saying.
	- Importing shows a preview dialog before anything is created: the CSV delimiter (re-read on
	  change), what each sheet holds and what stays behind. Confirming makes a private copy on this
	  device; nothing is uploaded.
-->
<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import ArtifactShell from '../ArtifactShell.svelte';
	import ArtifactLibrary from '../ArtifactLibrary.svelte';
	import SheetsGrid from './SheetsGrid.svelte';
	import { ArtifactSession, createArtifact, openArtifact, download, from64, Y } from '../session';
	import { captureScope, targets, WorkspaceError, type Scope, type Target } from '../bridge';
	import { serverWords } from '../serverWords';
	import { initialize, formatValue } from './model';
	import { LOSSES, type Loss } from './lossWords';
	import { Told } from './told';
	import { SheetWorker } from './workerClient';
	import { askTakes } from './serverRules';
	import { dropIdleStyles, refusedIn, THINGS, type Takes } from './sharedLimits';
	import type { Exported, ImportedSheet, ImportedWorkbook } from './engine.worker';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import { _, dateLocale } from '$lib/i18n';
	import '../workspace.css';
	import './sheets.css';

	let scope = $state<Scope | null>(null), active = $state<ArtifactSession | null>(null), busy = $state(false), error = $state(''), errorDetail = $state<unknown>(null);
	let importData = $state<ImportedWorkbook | null>(null), importFile = $state<File | null>(null), delimiter = $state(','), importOpen = $state(false);
	let selectionAnchor = $state<string | null>(null), focusAnchor = $state<string | null>(null), activeSheetId = $state('');
	let previousTarget: unknown, stopped = false, generation = 0, unsubscribe = () => {};
	const worker = new SheetWorker();
	const current = (own: number, owner: Scope) => !stopped && own === generation && owner.isCurrent();
	const isDelimited = $derived(!!importFile && /\.csv$/i.test(importFile.name));

	/** A file that is ready, waiting for a yes because of what it doesn't hold. */
	let ready = $state<(Exported & { name: string; format: string }) | null>(null);
	const lossText = ({ what, count, where }: Loss) => $_(LOSSES[what], { values: { count: count ?? 0, where: where ?? '' } });

	/** Our own sentences show; a browser or worker failure is logged and the cause stands in. */
	function fail(e: unknown, cause: string) {
		errorDetail = e;
		if (!(e instanceof Told || e instanceof WorkspaceError)) console.error('[sheets]', e);
		error = e instanceof Told ? $_(e.key, { values: e.values }) : e instanceof WorkspaceError ? $_(serverWords(e), { values: { file: $_('office.trouble.sheets') } }) : $_(cause);
	}
	async function run(fn: (owner: Scope, own: number) => Promise<void>, cause = 'office.sheets.open_failed') {
		const owner = scope;
		if (!owner) return;
		const own = ++generation;
		error = '';
		busy = true;
		try { await fn(owner, own); }
		catch (e) { if (current(own, owner)) fail(e, cause); }
		finally { if (current(own, owner)) busy = false; }
	}
	async function use(candidate: ArtifactSession, own: number, owner: Scope) {
		if (!current(own, owner)) { await candidate.close(); return; }
		if (candidate === active) { await candidate.close(); return; }
		const previous = active;
		if (previous && !(await previous.close())) { await candidate.close(); throw new Told('office.sheets.close_failed'); }
		if (!current(own, owner)) { await candidate.close(); return; }
		active = candidate;
		selectionAnchor = null;
		activeSheetId = '';
	}
	async function create() { await run(async (owner, own) => { focusAnchor = null; await use(await createArtifact(owner, 'sheets', $_('office.sheets.untitled'), (doc) => initialize(doc.getMap('data'))), own, owner); }, 'office.sheets.create_failed'); }
	async function open(id: string) { await run(async (owner, own) => { focusAnchor = null; await use(await openArtifact(owner, id, 'sheets'), own, owner); }); }
	async function library() {
		await run(async (owner, own) => {
			if (active && !(await active.close())) throw new Told('office.sheets.close_failed');
			if (current(own, owner)) { active = null; selectionAnchor = null; focusAnchor = null; }
		}, 'office.sheets.open_failed');
	}
	async function target(input: Target) { if (input.id) await run(async (owner, own) => { focusAnchor = input.anchor || null; await use(await openArtifact(owner, input.id!, 'sheets'), own, owner); }); }

	/** Read a CSV, TSV, XLSX or ODS file for the preview (CSV with the chosen delimiter). */
	async function parse(file: File, own: number, owner: Scope) {
		const buffer = await file.arrayBuffer();
		if (!current(own, owner)) return;
		const parsed = await worker.run<ImportedWorkbook>('import', { buffer, name: file.name, delimiter: file.name.toLowerCase().endsWith('.tsv') ? '\t' : delimiter });
		if (!current(own, owner)) return;
		importFile = file;
		importData = parsed;
		importOpen = true;
		worker.close();
	}
	async function loadFile(file: File) {
		await run(async (owner, own) => {
			const size = file.name.endsWith('.wabi.json') ? 24 : 12;
			if (file.size > size * 1024 * 1024) throw new Told('office.sheets.file_large', { size });
			if (file.name.endsWith('.wabi.json')) {
				const value = JSON.parse(await file.text());
				if (!current(own, owner)) return;
				if (value.schema !== 1 || value.kind !== 'sheets' || typeof value.update !== 'string') throw new Told('office.sheets.file_not_backup');
				const source = new Y.Doc();
				try {
					Y.applyUpdate(source, from64(value.update));
					const data = source.getMap('data');
					if (data.get('schema') !== 1 || !(data.get('sheets') instanceof Y.Map)) throw new Told('office.sheets.file_not_backup');
					// Source data stays separate until the new local transaction commits.
					await use(await createArtifact(owner, 'sheets', source.getText('title').toString(), (doc) => { const destination = doc.getMap('data'); for (const [key, item] of data) destination.set(key, item instanceof Y.Map || item instanceof Y.Array || item instanceof Y.Text ? item.clone() : item); }, 'native', undefined, { name: file.name, type: file.type, blob: file }), own, owner);
				} finally { source.destroy(); }
				return;
			}
			await parse(file, own, owner);
		}, 'office.sheets.file_broken');
	}
	/** The delimiter is chosen where it matters: in the preview, which re-reads the file. */
	async function changeDelimiter(next: string) {
		delimiter = next;
		const file = importFile;
		if (!file) return;
		await run(async (owner, own) => { await parse(file, own, owner); }, 'office.sheets.file_broken');
	}
	async function confirmImport() {
		await run(async (owner, own) => {
			if (!importData || !importFile) return;
			const data = importData, file = importFile, { writeBook } = await import('./fileSnapshot');
			if (!current(own, owner)) return;
			const candidate = await createArtifact(owner, 'sheets', file.name, (doc) => {
				doc.transact(() => writeBook(doc.getMap('data'), data));
			}, 'native', undefined, { name: file.name, type: file.type, blob: file });
			await use(candidate, own, owner);
			if (current(own, owner)) { importData = null; importFile = null; importOpen = false; }
			worker.close();
		}, 'office.sheets.create_failed');
	}
	const FORMATS: { format: 'xlsx' | 'ods' | 'csv' | 'tsv'; key: string; label: string }[] = [
		{ format: 'xlsx', key: 'office.sheets.export_xlsx', label: 'XLSX (.xlsx)' },
		{ format: 'ods', key: 'office.sheets.export_ods', label: 'ODS (.ods)' },
		{ format: 'csv', key: 'office.sheets.export_csv', label: 'CSV (.csv)' },
		{ format: 'tsv', key: 'office.sheets.export_tsv', label: 'TSV (.tsv)' }
	];
	async function exportFile(format: string) {
		await run(async (owner, own) => {
			const source = active;
			if (!source) return;
			await source.flush();
			const { fileBook } = await import('./fileSnapshot'); // only who opens or saves a file needs this
			if (!current(own, owner)) return;
			const book = fileBook(source.data), activeId = book.sheets.some((sheet) => sheet.id === activeSheetId) ? activeSheetId : book.sheets[0]?.id;
			if (!activeId) throw new Told('office.sheets.sheet_gone');
			const original = ['xlsx', 'ods'].includes(format) && /\.(?:xlsx|ods)$/i.test(source.record.original?.name ?? '') ? await source.record.original!.blob.arrayBuffer() : undefined;
			const result = await worker.run<Exported>('export', { book, format, activeId, original });
			worker.close();
			if (!current(own, owner)) return;
			const comments = source.record.reviews.length, protections = source.record.meta?.protectedRanges?.length ?? 0;
			if (comments) result.left.push({ what: 'comments', count: comments });
			if (protections && ['xlsx', 'ods'].includes(format)) result.left.push({ what: 'protections' });
			ready = { ...result, name: `${source.title.replace(/\.(?:xlsx|ods|csv|tsv)$/i, '')}.${format}`, format };
			if (!ready.left.length) saveReady();
		}, 'office.sheets.save_failed');
	}
	function saveReady() {
		if (ready) download(ready.name, new Blob([ready.bytes], { type: ready.type }));
		ready = null;
	}
	function saveOriginal() {
		const original = active?.record.original;
		if (original) download(original.name, original.blob);
	}
	/** How much of the top left corner is filled, up to five by five. */
	function corner(sheet: ImportedSheet) {
		const filled = sheet.cells.filter((cell) => cell.input !== '' && cell.r < 5 && cell.c < 5);
		return { rows: Math.max(0, ...filled.map((cell) => cell.r + 1)), columns: Math.max(0, ...filled.map((cell) => cell.c + 1)) };
	}
	/** The first rows of a sheet as they will look. */
	function peek(sheet: ImportedSheet, r: number, c: number): string {
		const cell = sheet.cells.find((one) => one.r === r && one.c === c);
		if (!cell) return '';
		const value = cell.literal !== undefined ? cell.literal : cell.cached;
		return value === undefined ? cell.input : formatValue(value, cell.style ?? {}, $dateLocale);
	}
	// What each format holds is its row's hint.
	let table = $state<SheetsGrid>();
	const exports = $derived<MenuEntry[]>([...FORMATS.map((item) => ({ id: `export-${item.format}`, label: item.label, icon: 'download', keepCase: true, hint: $_(item.key).split(' · ')[1] ?? '', disabled: busy, onSelect: () => void exportFile(item.format) }) satisfies MenuEntry),
		{ id: 'print', label: $_('office.sheets.print'), icon: 'print', shortcut: 'Ctrl P', hint: $_('office.sheets.print_help'), disabled: busy, onSelect: () => void table?.print() }]);
	/** One thing this server doesn't take would hold up the whole spreadsheet, so the share dialog names it first. */
	async function obstacle(): Promise<string | null> {
		const source = active;
		if (!source) return null;
		let takes: Takes;
		try { takes = await askTakes(source.scope); }
		catch { return null; } // No answer: sharing itself says what is wrong.
		const refused = refusedIn(source.data, takes);
		if (!refused.length) { dropIdleStyles(source.data, takes, 'local'); return null; }
		const long = refused.find((item) => item.what === 'long');
		if (long) return $_('office.sheets.share_long', { values: { cell: long.name } });
		return $_('office.sheets.share_older', { values: { things: refused.map((item) => item.what in THINGS ? $_(THINGS[item.what as keyof typeof THINGS]) : item.name).join(', ') } });
	}
	async function useCopy(copy: ArtifactSession) {
		const owner = scope;
		if (!owner) { await copy.close(); return; }
		focusAnchor = null;
		await use(copy, ++generation, owner);
	}
	function cancelFile() { worker.close(); generation++; busy = false; importData = null; importFile = null; importOpen = false; }
	onMount(() => {
		void captureScope().then((owner) => {
			if (stopped || !owner.isCurrent()) return;
			scope = owner;
			unsubscribe = targets.subscribe((value) => { if (value.sheets && value.sheets !== previousTarget) { previousTarget = value.sheets; void target(value.sheets); } });
		}).catch((e) => { if (!stopped) fail(e, 'office.sheets.open_failed'); });
	});
	onDestroy(() => { stopped = true; generation++; unsubscribe(); worker.close(); if (active) void active.close(); });
</script>

{#snippet status()}
	{#if busy && !importOpen}
		<div class="sheet-notice">
			<Notice tone="info" title={$_('office.sheets.working')} text={$_('office.sheets.stays_here')}>
				{#snippet actions()}<button type="button" class="w-btn w-btn--sm" onclick={cancelFile}>{$_('common.cancel')}</button>{/snippet}
			</Notice>
		</div>
	{/if}
	{#if error && !importOpen}
		<div class="sheet-notice">
			<Notice title={error} text={$_(active ? 'office.sheets.unchanged' : 'office.sheets.nothing_changed')} error={errorDetail}>
				{#snippet actions()}
					{#if active}<button type="button" class="w-btn w-btn--sm" onclick={() => download(`${active!.title}.wabi.json`, active!.recovery())}>{$_('office.trouble.export')}</button>{:else}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (error = '')}>{$_('common.close')}</button>{/if}
				{/snippet}
			</Notice>
		</div>
	{/if}
{/snippet}

{#if scope && active}
	{#key active.id}
		<ArtifactShell session={active} onlibrary={library} {selectionAnchor} onanchor={(anchor) => (focusAnchor = anchor)} oncopy={useCopy} beforeshare={obstacle} {exports}>
			<div class="sheets-page">
				<LoadLine active={busy} label={$_('office.sheets.working')} class="sheets-line" />
				{@render status()}
				<SheetsGrid bind:this={table} session={active} onselection={(anchor) => (selectionAnchor = anchor)} onactivesheet={(id) => (activeSheetId = id)} {focusAnchor} />
			</div>
		</ArtifactShell>
	{/key}
{:else if scope}
	<section class="wabi-workspace sheets-library">
		<LoadLine active={busy} label={$_('office.sheets.working')} class="sheets-line" />
		{@render status()}
		<ArtifactLibrary {scope} kind="sheets" label={$_('places.sheets')} onopen={open} onnew={create} onimport={loadFile} accept=".csv,.tsv,.xlsx,.ods,.wabi.json" />
	</section>
{:else}
	<section class="wabi-workspace sheets-library">{@render status()}</section>
{/if}

<BaseModal isOpen={importOpen} onClose={() => { if (!busy) cancelFile(); }} size="md" padded title={importFile ? $_('office.sheets.import_title', { values: { file: importFile.name } }) : ''} note={$_('office.sheets.nothing_uploaded')} ariaLabel={$_('office.sheets.import_label')}>
	<div class="sheet-import">
		{#if isDelimited}
			<label class="sheet-import__field"><span class="w-label">{$_('office.sheets.separator')}</span>
				<span class="w-field sheet-import__select"><select value={delimiter} disabled={busy} onchange={(event) => void changeDelimiter(event.currentTarget.value)}><option value=",">{$_('office.sheets.separator_comma')}</option><option value=";">{$_('office.sheets.separator_semicolon')}</option><option value={'\t'}>{$_('office.sheets.separator_tab')}</option></select></span>
			</label>
		{/if}
		{#if error}<Notice title={error} text={$_('office.sheets.nothing_changed')} error={errorDetail} />{/if}
		{#if importData}
			{#each importData.sheets as sheet}
				{@const size = corner(sheet)}
				<section class="sheet-import__sheet">
					<h3 class="sheet-import__name">{sheet.name}</h3>
					<p class="sheet-import__facts">{$_('office.sheets.import_facts', { values: { rows: sheet.rows, columns: sheet.columns, cells: sheet.cells.filter((cell) => cell.input !== '').length } })}</p>
					{#if size.rows}<div class="sheet-import__preview">
						<table><tbody>{#each { length: size.rows } as _row, r}<tr>{#each { length: size.columns } as _column, c}<td>{peek(sheet, r, c)}</td>{/each}</tr>{/each}</tbody></table>
					</div>{/if}
				</section>
			{/each}
			{#if importData.left.length}
				<section class="sheet-import__sheet">
					<h3 class="sheet-import__name">{$_('office.sheets.import_left')}</h3>
					<ul class="sheet-import__left">{#each importData.left as loss}<li>{lossText(loss)}</li>{/each}</ul>
				</section>
			{/if}
		{/if}
		<p class="sheet-import__limits">{$_('office.sheets.import_kept')}</p>
	</div>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={cancelFile}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy || !importData} onclick={() => void confirmImport()}>{$_('office.sheets.import_open')}</button>
	</div>
</BaseModal>

<BaseModal isOpen={!!ready?.left.length} onClose={() => (ready = null)} size="sm" padded title={$_('office.sheets.save_title')} note={ready?.name} ariaLabel={$_('office.sheets.save_title')}>
	<div class="sheet-import">
		<ul class="sheet-import__left">{#each ready?.left ?? [] as loss}<li>{lossText(loss)}</li>{/each}</ul>
		<p class="sheet-import__limits">{$_('office.sheets.save_kept')}</p>
	</div>
	<div slot="footer" class="w-dialog__foot sheet-save__foot">
		<button type="button" class="w-btn w-btn--quiet" onclick={() => (ready = null)}>{$_('common.cancel')}</button>
		{#if active?.record.original}<button type="button" class="w-btn" onclick={saveOriginal}>{$_('office.sheets.save_original')}</button>{/if}
		<button type="button" class="w-btn w-btn--primary" onclick={saveReady}>{$_('office.sheets.save_anyway')}</button>
	</div>
</BaseModal>
