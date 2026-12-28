<!-- Change notes by kind. The words can come from any project, so they go through the document renderer. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { renderLoreDocument } from '$lib/lore/documentMarkdown';
	import { CHANGE_KINDS, type ChangeNote } from '../../../../../shared/changeNotes';

	let { notes, hosts = false, pictureOf, pullRequestUrl, onOpen }: {
		notes: readonly ChangeNote[];
		/** Also what whoever runs a server has to know. */
		hosts?: boolean;
		pictureOf?: (note: ChangeNote) => string | null;
		pullRequestUrl?: (number: number) => string;
		/** Opens the commit that brought a note; undefined for a note whose commit is not known. */
		onOpen?: (note: ChangeNote) => (() => void) | undefined;
	} = $props();

	const TITLES = { new: 'whats_new.kind_new', better: 'whats_new.kind_better', fixed: 'whats_new.kind_fixed' } as const;
	const groups = $derived([...CHANGE_KINDS, null]
		.map((kind) => ({ kind, notes: notes.filter((note) => note.kind === kind && note.text) }))
		.filter((group) => group.notes.length));
	const forHosts = $derived(hosts ? notes.filter((note) => note.hosts) : []);
</script>

{#snippet row(note: ChangeNote, text: string, extras: boolean)}
	{@const picture = extras ? pictureOf?.(note) : null}
	{@const open = extras ? onOpen?.(note) : undefined}
	<li>
		<span class="area">{note.area}</span>
		<div class="note">
			<!-- eslint-disable-next-line svelte/no-at-html-tags -- DOMPurify, in renderLoreDocument -->
			<div class="words">{@html renderLoreDocument(text)}</div>
			{#if picture}<img src={picture} alt={note.pictureText} loading="lazy" />{/if}
			{#if open || (extras && pullRequestUrl && note.prs.length)}
				<p class="links">
					{#if open}<button type="button" onclick={open}>{$_('whats_new.see_change')}</button>{/if}
					{#if pullRequestUrl}{#each note.prs as pr (pr)}<a href={pullRequestUrl(pr)} target="_blank" rel="noopener noreferrer" aria-label={$_('whats_new.pull_request', { values: { number: pr } })}>#{pr}</a>{/each}{/if}
				</p>
			{/if}
		</div>
	</li>
{/snippet}

<div class="changes">
	{#each groups as group (group.kind)}
		<section>
			{#if group.kind}<h4 class="w-kicker">{$_(TITLES[group.kind])}</h4>{/if}
			<ul>{#each group.notes as note (note.path)}{@render row(note, note.text, true)}{/each}</ul>
		</section>
	{/each}
	{#if forHosts.length}
		<section>
			<h4 class="w-kicker">{$_('whats_new.hosts')}</h4>
			<ul>{#each forHosts as note (note.path)}{@render row(note, note.hosts, false)}{/each}</ul>
		</section>
	{/if}
</div>

<style>
	.changes { container-type: inline-size; }
	section + section { margin-top: 20px; }
	h4 { margin: 0 0 4px; }
	ul { margin: 0; padding: 0; list-style: none; }
	li { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr); gap: 4px 16px; padding: 10px 0; border-top: var(--w-bw) solid var(--w-line); }
	.area { color: var(--w-text); font: var(--w-t-label); }
	.words { max-width: 68ch; color: var(--w-text); font: var(--w-t-ui); overflow-wrap: anywhere; }
	.words :global(:is(p, ul, ol)) { margin: 0; }
	.words :global(:is(p, ul, ol) + :is(p, ul, ol)) { margin-top: 6px; }
	.words :global(:is(ul, ol)) { padding-inline-start: 1.1em; }
	.words :global(li) { display: list-item; padding: 0; border: 0; }
	.words :global(ul) { list-style: disc; }
	.words :global(code) { font: var(--w-t-mono); }
	img { display: block; max-width: min(100%, 520px); max-height: 320px; margin-top: 10px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-sm); }
	.links { display: flex; flex-wrap: wrap; gap: 12px; margin: 4px 0 0; font: var(--w-t-small); }
	.links :is(a, button) { padding: 0; border: 0; background: none; color: var(--w-mute); font: inherit; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
	.links :is(a, button):hover { color: var(--w-text); }
	.links :is(a, button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	@container (max-width: 480px) { li { grid-template-columns: minmax(0, 1fr); } }
</style>
