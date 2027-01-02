<!--
	What's new in a project: its change notes when it keeps some (`changes/`, see changes/README.md),
	then every publish by day with who made it and which files. New since the last visit is marked.
	A commit that brought a note reads as the note.
-->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { _ } from '$lib/i18n';
	import { downloadLoreFileText, getSignedLoreUrl, type LoreChangeEntry, type LoreFileInfo, type LoreRevision } from '$lib/api/lore';
	import { revisionAuthor } from '$lib/lore/revisionAuthor';
	import { revisionDays } from '$lib/lore/revisionDays';
	import { changeRows, type ChangedFile, type ChangeRow } from '$lib/lore/whatsNew';
	import { previewKind, revisionSummary } from '$lib/lore/workspacePresentation';
	import { NEXT, groupChangeNotes, isChangeNotePath, noteTitle, readChangeNote, releaseDay, type ChangeNote } from '../../../../../shared/changeNotes';
	import ChangeNoteList from '../changes/ChangeNoteList.svelte';
	import LorePushCalendar from './LorePushCalendar.svelte';

	let { revisions, feed, feedError, files, channelId, seen, me, mirror = false, getToken, isActive, onOpenCommit }: {
		revisions: readonly LoreRevision[]; feed: readonly LoreChangeEntry[]; feedError: string; files: readonly LoreFileInfo[]; channelId: number;
		/** When this person last looked, before this visit. */
		seen: number | null; me: number;
		/** A mirror holds only the newest commit of the original. */
		mirror?: boolean;
		getToken: () => string; isActive: () => boolean;
		onOpenCommit: (hash: string, file?: ChangedFile) => void;
	} = $props();

	const STEP = 60, FILES = 4, NOTES = 60;
	let alive = true;
	onDestroy(() => { alive = false; });
	let texts = $state.raw(new Map<string, string>());
	let pictures = $state.raw(new Map<string, string>());
	let limit = $state(STEP);
	let opened = $state<Record<string, boolean>>({});

	// A note and a picture are read once for each version of the file.
	const version = (file: LoreFileInfo) => `${file.path}\n${file.etag ?? ''}`;
	const noteFiles = $derived.by(() => {
		const byPath = new Map(files.filter((file) => isChangeNotePath(file.path)).map((file) => [file.path, file]));
		return groupChangeNotes([...byPath.keys()].map((path) => readChangeNote(path, ''))).flatMap((release) => release.notes).slice(0, NOTES).map((note) => byPath.get(note.path)!);
	});
	const notes = $derived(noteFiles.flatMap((file) => { const text = texts.get(version(file)); return text === undefined ? [] : [readChangeNote(file.path, text)]; }));
	const releases = $derived(groupChangeNotes(notes));
	const noteAt = $derived(new Map(notes.map((note) => [note.path, note])));

	const rows = $derived(changeRows(revisions, feed, seen, me));
	const fresh = $derived(rows.filter((row) => row.fresh).length);
	const days = $derived(revisionDays(rows.slice(0, limit)));
	/** The newest commit that touched a file. */
	const commitOf = $derived.by(() => {
		const map = new Map<string, ChangedFile>();
		for (const row of rows) for (const file of row.files) if (!map.has(file.path)) map.set(file.path, file);
		return map;
	});

	$effect(() => { const wanted = noteFiles; untrack(() => void loadNotes(wanted)); });

	async function loadNotes(wanted: readonly LoreFileInfo[]) {
		const missing = wanted.filter((file) => !texts.has(version(file)));
		// A few at a time: a project can hold many.
		for (let index = 0; index < missing.length; index += 6) {
			const read = await Promise.all(missing.slice(index, index + 6).map(async (file) => {
				try { return [version(file), (await downloadLoreFileText(getToken(), channelId, file.path)).content] as const; } catch { return null; }
			}));
			if (!alive || !isActive()) return;
			texts = new Map([...texts, ...read.filter((one) => one !== null)]);
		}
		for (const note of notes) {
			const file = note.picture && previewKind(note.picture) === 'image' ? files.find((one) => one.path === `${note.path.slice(0, note.path.lastIndexOf('/'))}/${note.picture}`) : undefined;
			if (!file || pictures.has(note.path)) continue;
			try { const url = await getSignedLoreUrl(getToken(), channelId, file.path); if (!alive || !isActive()) return; pictures = new Map([...pictures, [note.path, url]]); } catch { /* The words stand without it. */ }
		}
	}
	function releaseName(id: string): string {
		return id === NEXT ? $_('whats_new.lore_next') : releaseDay(id)?.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) ?? id;
	}
	const openNote = (note: ChangeNote) => { const file = commitOf.get(note.path); return file ? () => onOpenCommit(file.hash, file) : undefined; };
	const notesIn = (row: ChangeRow) => row.files.flatMap((file) => (file.action === 'delete' ? [] : noteAt.get(file.path) ?? []));
	/** The day of the last look, or the time when that was today. */
	const since = $derived.by(() => {
		if (seen === null) return '';
		const last = new Date(seen);
		return last.toDateString() === new Date().toDateString() ? last.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : last.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
	});
</script>

{#if releases.length}
	<div class="notes">
		{#each releases as release, index (release.id)}
			<details use:opensWhen={untrack(() => index === 0)}>
				<summary>{releaseName(release.id)} <span class="w-count">{release.notes.length}</span></summary>
				<ChangeNoteList notes={release.notes} hosts pictureOf={(note) => pictures.get(note.path) ?? null} onOpen={openNote} />
			</details>
		{/each}
	</div>
{/if}

{#if fresh}<p class="since"><span class="w-dot w-dot--accent" aria-hidden="true"></span> {$_('whats_new.lore_since', { values: { count: fresh, day: since } })}</p>{/if}
{#if mirror}<p class="quiet">{$_('whats_new.lore_mirror')}</p>{/if}
{#if feedError}<p class="quiet" role="alert">{$_('lore_log.files_failed')}</p>{/if}

{#each days as day (day.key)}
	<section>
		<h3 class="w-kicker">{day.label}</h3>
		<ol>
			{#each day.rows as { revision: row, time } (row.hash)}
				{@const summary = revisionSummary(row.message)}
				{@const told = notesIn(row)}
				{@const shown = opened[row.hash] ? row.files : row.files.slice(0, FILES)}
				<li>
					<time>{time}</time>
					<div class="what">
						<button type="button" class="title" onclick={() => onOpenCommit(row.hash)}>
							{#if row.fresh}<span class="w-dot w-dot--accent" aria-hidden="true"></span><span class="sr-only">{$_('whats_new.kind_new')}</span>{/if}
							{#if told.length}{told[0].area ? `${told[0].area}: ` : ''}{noteTitle(told[0])}{:else}{summary.title}{/if}
						</button>
						{#each told.slice(1) as note (note.path)}<p>{note.area ? `${note.area}: ` : ''}{noteTitle(note)}</p>{/each}
						{#if told.length}<p class="quiet">{summary.title}</p>{:else if summary.detail}<p class="detail">{summary.detail}</p>{/if}
						{#if row.files.length}
							<ul>
								{#each shown as file (file.path)}<li><button type="button" class:gone={file.action === 'delete'} title={$_('whats_new.see_change')} onclick={() => onOpenCommit(file.hash, file)}>{file.path}</button></li>{/each}
								{#if row.files.length > shown.length}<li><button type="button" class="more" onclick={() => (opened[row.hash] = true)}>{$_('whats_new.more_files', { values: { count: row.files.length - shown.length } })}</button></li>{/if}
							</ul>
						{/if}
					</div>
					<span class="who">{$revisionAuthor(row)}</span>
				</li>
			{/each}
		</ol>
	</section>
{:else}<p class="quiet">{$_('lore_history.no_revisions')}</p>{/each}
{#if rows.length > limit}<button type="button" class="w-btn w-btn--sm older" onclick={() => (limit += STEP)}>{$_('whats_new.older')}</button>{/if}
{#if !mirror && rows.length}<div class="calendar"><LorePushCalendar {revisions} /></div>{/if}

<style>
	.notes { margin-bottom: 20px; }
	summary { padding: 8px 0; color: var(--w-text); font: var(--w-t-label); cursor: pointer; }
	.since { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; color: var(--w-text); font: var(--w-t-label); }
	section { margin-top: 24px; }
	h3 { margin: 0 0 6px; }
	ol, ul { margin: 0; padding: 0; list-style: none; }
	ol > li { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr) auto; align-items: baseline; gap: 12px; padding: 8px 0; border-top: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	time { color: var(--w-faint); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }
	.what { min-width: 0; overflow-wrap: anywhere; }
	.what button { padding: 0; border: 0; background: none; text-align: start; overflow-wrap: anywhere; cursor: pointer; }
	.what button:hover { text-decoration: underline; text-underline-offset: 3px; }
	.what button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.title { color: var(--w-text); font: inherit; }
	.title .w-dot { margin-inline-end: 6px; vertical-align: 1px; }
	.what p { margin: 2px 0 0; }
	.detail { color: var(--w-mute); font: var(--w-t-small); white-space: pre-line; }
	ul { display: flex; flex-wrap: wrap; gap: 2px 14px; margin-top: 4px; }
	ul button { color: var(--w-mute); font: var(--w-t-mono); }
	ul button.gone { text-decoration: line-through; }
	ul button.more { font: var(--w-t-small); }
	.who, .quiet { color: var(--w-mute); font: var(--w-t-small); }
	.older { margin-top: 16px; }
	.calendar { margin-top: 36px; }
	@container (max-width: 560px) {
		ol > li { grid-template-columns: minmax(0, 1fr) auto; }
		.what { grid-column: 1 / -1; grid-row: 1; }
	}
</style>
